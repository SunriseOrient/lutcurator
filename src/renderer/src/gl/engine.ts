import { ref } from 'vue'
import { LutRenderer, type PhotoBucket } from './renderer'

/**
 * 渲染器「代」编号。上下文丢失并重建后自增，网格单元把它纳入 watch 依赖，
 * 从而自动重绘——否则界面会一直停在之前的错误态。
 */
export const engineEpoch = ref(0)

/** 网格纹理的默认尺寸；实际值由首选项「预览图质量」决定（见 settings store） */
export const GRID_TEXTURE_SIZE = 512

/**
 * 全局唯一的 WebGL 渲染器（离屏）。
 * 网格单元与对比弹窗都复用它，结果通过 ImageBitmap 贴到各自的 2D canvas，
 * 从而把 WebGL 上下文数量固定为 1，避免浏览器上下文上限与泄漏问题。
 */
let renderer: LutRenderer | null = null
let offscreen: OffscreenCanvas | null = null
let initFailed = false

/** 渲染进程的异常同步写进主进程日志，便于用户回看 */
function logError(message: string): void {
  console.error(message)
  try {
    void window.lutelier.app.log('engine', 'error', message)
  } catch {
    // preload 未就绪时忽略
  }
}

/** 丢弃当前渲染器与所有「已加载」记录：上下文丢失后这些标记全是错的 */
function resetRenderer(): void {
  if (renderer) {
    try {
      renderer.dispose()
    } catch {
      // 上下文已丢失时 delete 调用可能抛错，忽略
    }
  }
  renderer = null
  photoLoaded.clear()
  lutLoaded.clear()
  photoPending.clear()
  lutPending.clear()
  engineEpoch.value++
}

function getRenderer(): LutRenderer | null {
  // 上下文丢失：所有纹理作废，重建一只新的
  if (renderer?.lost) {
    logError('WebGL 上下文丢失，重建渲染器')
    resetRenderer()
  }
  if (renderer) return renderer
  if (initFailed) return null
  try {
    offscreen = new OffscreenCanvas(GRID_TEXTURE_SIZE, GRID_TEXTURE_SIZE)
    renderer = new LutRenderer(offscreen)
    return renderer
  } catch (e) {
    logError(`WebGL2 初始化失败：${e instanceof Error ? e.message : String(e)}`)
    initFailed = true
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 资源加载（含并发限制）                                              */
/* ------------------------------------------------------------------ */

const photoLoaded = new Set<string>()
const photoPending = new Map<string, Promise<boolean>>()
const lutLoaded = new Set<number>()
const lutPending = new Map<number, Promise<boolean>>()

/**
 * 当前网格真正需要的照片纹理键。快速滚动时，滚出视野的旧请求
 * 在解码返回后不再上传纹理，避免把可见单元的纹理挤出 LRU。
 */
const wantedPhotos = new Set<string>()
let wantedActive = false

export function setWantedGrid(photoKeys: Iterable<string>): void {
  wantedPhotos.clear()
  for (const k of photoKeys) wantedPhotos.add(k)
  wantedActive = wantedPhotos.size > 0
}

export function clearWantedGrid(): void {
  wantedPhotos.clear()
  // 网格已卸载：后续迟到的请求一律不再上传
  wantedActive = true
}

let inFlight = 0
const MAX_INFLIGHT = 6
const waiters: Array<() => void> = []

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_INFLIGHT) {
    await new Promise<void>((resolve) => waiters.push(resolve))
  }
  inFlight++
  try {
    return await fn()
  } finally {
    inFlight--
    const next = waiters.shift()
    if (next) next()
  }
}

export function photoKey(photoId: number, size: number): string {
  return `p${photoId}@${size}`
}

export async function ensurePhoto(
  photoId: number,
  size = GRID_TEXTURE_SIZE,
  bucket: PhotoBucket = 'grid',
  opts?: { force?: boolean }
): Promise<boolean> {
  const r = getRenderer()
  if (!r) return false
  const key = photoKey(photoId, size)
  if (photoLoaded.has(key) && r.hasPhoto(key, bucket)) return true

  const pending = photoPending.get(key)
  if (pending) return pending

  const task = withSlot(async () => {
    const wantWebp = bucket === 'grid'
    const res = await window.lutelier.photo.preview(
      photoId,
      size,
      wantWebp ? 'webp' : 'raw'
    )
    if (!res.ok) throw new Error(res.message)

    // 网格已换视图：这张照片不再需要，跳过上传（自检等强制请求除外）
    if (bucket === 'grid' && !opts?.force && wantedActive && !wantedPhotos.has(key)) {
      return false
    }

    const renderer = getRenderer()!
    if (res.data.format === 'webp') {
      let bitmap: ImageBitmap | null = null
      try {
        const blob = new Blob([res.data.data], { type: 'image/webp' })
        bitmap = await createImageBitmap(blob, {
          imageOrientation: 'flipY',
          premultiplyAlpha: 'none'
        })
        renderer.uploadPhotoBitmap(key, bitmap.width, bitmap.height, bitmap, bucket)
      } catch {
        // 编码路径失败时退回原始像素，保证功能可用
        const raw = await window.lutelier.photo.preview(photoId, size, 'raw')
        if (!raw.ok) throw new Error(raw.message)
        renderer.uploadPhoto(key, raw.data.width, raw.data.height, raw.data.data, bucket)
      } finally {
        bitmap?.close()
      }
    } else {
      // 渲染器可能已淘汰该纹理，但 ensure 时已确认 hasPhoto，无需重复上传
      renderer.uploadPhoto(key, res.data.width, res.data.height, res.data.data, bucket)
    }
    photoLoaded.add(key)
    return true
  })
  photoPending.set(key, task)
  try {
    return await task
  } catch (e) {
    logError(
      `加载照片失败 photo=${photoId} size=${size} bucket=${bucket}：${e instanceof Error ? e.message : String(e)}`
    )
    return false
  } finally {
    photoPending.delete(key)
  }
}

export async function ensureLut(lutId: number): Promise<boolean> {
  const r = getRenderer()
  if (!r) return false
  if (lutLoaded.has(lutId) && r.hasLut(lutId)) return true

  const pending = lutPending.get(lutId)
  if (pending) return pending

  const task = withSlot(async () => {
    const res = await window.lutelier.lut.data(lutId)
    if (!res.ok) throw new Error(res.message)
    const d = res.data
    getRenderer()!.uploadLut(d.lutId, d.size, d.domainMin, d.domainMax, d.data)
    lutLoaded.add(lutId)
    return true
  })
  lutPending.set(lutId, task)
  try {
    return await task
  } catch (e) {
    logError(`加载 LUT 失败 lut=${lutId}：${e instanceof Error ? e.message : String(e)}`)
    return false
  } finally {
    lutPending.delete(lutId)
  }
}

export function invalidateLut(lutId: number): void {
  lutLoaded.delete(lutId)
}

/* ------------------------------------------------------------------ */
/* 绘制                                                               */
/* ------------------------------------------------------------------ */

export interface PaintRequest {
  photoId: number
  photoSize: number
  lutId: number | null
  intensity: number
  /** >= 0 时启用分割对比 */
  split?: number
  width: number
  height: number
  /** 网格缩略图与对比弹窗使用不同的纹理池与绘制路径 */
  bucket?: PhotoBucket
  /**
   * 按目标尺寸 1:1 渲染（不做固定画布缩放）。
   * 用于 GPU/CPU 一致性自检，避免缩放重采样影响比对结果。
   */
  exact?: boolean
}

/**
 * 把渲染结果画到目标 2D canvas。
 * 调用前必须已 await ensurePhoto / ensureLut。
 */
/* ------------------------------------------------------------------ */
/* 视图预热：统计当前网格需要的照片与 LUT，按顺序加载并上报进度          */
/* ------------------------------------------------------------------ */

let warmKey = ''
let warmRunning = false

export interface WarmProgress {
  done: number
  total: number
  active: boolean
}

/**
 * 为一个视图预加载所需的照片与 LUT 纹理，并回报进度。
 * LUT 浏览模式下照片只有一张，其余是 LUT；相片浏览模式下 LUT 只有一支，其余是照片。
 */
export async function warmView(
  photoIds: number[],
  lutIds: number[],
  size: number,
  onProgress: (p: WarmProgress) => void
): Promise<void> {
  const key = `${photoIds.join(',')}|${lutIds.join(',')}|${size}`
  if (warmRunning && warmKey === key) return

  const r = getRenderer()
  if (!r) return

  const missingPhotos = photoIds.filter((id) => !r.hasPhoto(photoKey(id, size)))
  const missingLuts = lutIds.filter((id) => !r.hasLut(id))
  const total = missingPhotos.length + missingLuts.length

  if (total === 0) {
    onProgress({ done: 0, total: 0, active: false })
    return
  }

  warmKey = key
  warmRunning = true
  let done = 0
  onProgress({ done: 0, total, active: true })

  const jobs: Array<() => Promise<unknown>> = [
    ...missingPhotos.map((id) => () => ensurePhoto(id, size)),
    ...missingLuts.map((id) => () => ensureLut(id))
  ]

  const next = async (): Promise<void> => {
    while (jobs.length > 0) {
      // 视图已经切换：放弃旧任务
      if (warmKey !== key) return
      const job = jobs.shift()!
      try {
        await job()
      } finally {
        done++
        onProgress({ done, total, active: done < total })
      }
    }
  }

  await Promise.all(Array.from({ length: 4 }, () => next()))

  if (warmKey === key) {
    warmRunning = false
    onProgress({ done: total, total, active: false })
  }
}

export interface ParityReport {
  width: number
  height: number
  pixels: number
  maxDiff: number
  meanDiff: number
  /** 差值超过 1 的像素比例 */
  overOneRatio: number
}

/**
 * GPU / CPU 渲染一致性自检。
 * 同一张照片、同一支 LUT、同一强度：GPU 光栅化结果 vs 主进程 CPU 逐像素结果。
 */
export async function runParityCheck(
  photoId: number,
  lutId: number,
  intensity: number,
  size = 256
): Promise<ParityReport> {
  const photoOk = await ensurePhoto(photoId, size, 'grid', { force: true })
  const lutOk = await ensureLut(lutId)
  if (!photoOk || !lutOk) throw new Error('资源未就绪')

  const cpu = await window.lutelier.debug.applyLut({ photoId, lutId, maxSize: size, intensity })
  if (!cpu.ok) throw new Error(cpu.message)

  const { width, height } = cpu.data
  const cpuPixels = new Uint8Array(cpu.data.data)

  const canvas = document.createElement('canvas')
  const ok = paintToCanvas(canvas, {
    photoId,
    photoSize: size,
    lutId,
    intensity,
    width,
    height,
    exact: true
  })
  if (!ok) throw new Error('GPU 渲染失败')

  const ctx = canvas.getContext('2d')!
  const gpuPixels = ctx.getImageData(0, 0, width, height).data

  let maxDiff = 0
  let sum = 0
  let overOne = 0
  const total = width * height

  for (let i = 0; i < total; i++) {
    let pixelMax = 0
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(gpuPixels[i * 4 + c] - cpuPixels[i * 4 + c])
      sum += d
      if (d > pixelMax) pixelMax = d
    }
    if (pixelMax > maxDiff) maxDiff = pixelMax
    if (pixelMax > 1) overOne++
  }

  return {
    width,
    height,
    pixels: total,
    maxDiff,
    meanDiff: sum / (total * 3),
    overOneRatio: overOne / total
  }
}

export function paintToCanvas(target: HTMLCanvasElement, req: PaintRequest): boolean {
  const r = getRenderer()
  if (!r) return false

  const bucket: PhotoBucket = req.bucket ?? 'grid'
  const key = photoKey(req.photoId, req.photoSize)
  if (!r.hasPhoto(key, bucket)) return false
  if (req.lutId != null && !r.hasLut(req.lutId)) return false

  const ctx = target.getContext('2d')
  if (!ctx) return false
  if (target.width !== req.width || target.height !== req.height) {
    target.width = req.width
    target.height = req.height
  }

  const opts = { intensity: req.intensity, split: req.split }

  if (bucket === 'modal' || req.exact) {
    r.renderSized(key, req.lutId, opts, req.width, req.height, bucket)
    const bmp = r.transferBitmap()
    ctx.clearRect(0, 0, req.width, req.height)
    ctx.drawImage(bmp, 0, 0)
    bmp.close()
    return true
  }

  // 网格：按单元格设备像素尺寸渲染，再缩放到画布目标尺寸
  const size = gridRenderSize(req.width, req.height)
  r.renderGrid(key, req.lutId, opts, size.width, size.height)
  const bmp = r.transferBitmap()
  ctx.clearRect(0, 0, req.width, req.height)
  ctx.drawImage(bmp, 0, 0, size.width, size.height, 0, 0, req.width, req.height)
  bmp.close()
  return true
}

/** 网格离屏尺寸上限（2x DPR 下大图标也足够） */
const GRID_MAX_SIDE = 1024

/**
 * 网格渲染尺寸：不超过目标设备像素，最大边封顶 1024，并按 8px 量化。
 * 量化让尺寸接近的格子共用同一块离屏缓冲，减少 WebGL drawing buffer 重建次数。
 */
export function gridRenderSize(
  width: number,
  height: number
): { width: number; height: number } {
  const scale = Math.min(1, GRID_MAX_SIDE / Math.max(1, width, height))
  const quantize = (v: number): number => Math.max(8, Math.round((v * scale) / 8) * 8)
  return { width: quantize(width), height: quantize(height) }
}

/* ------------------------------------------------------------------ */
/* 绘制调度：限制每帧绘制数量与耗时，避免滚动时成批绘制造成卡顿            */
/* ------------------------------------------------------------------ */

interface PaintJob {
  sizeKey: string
  run: () => void
  alive: () => boolean
}

const paintQueue: PaintJob[] = []
const PAINT_MAX_PER_FRAME = 3
const PAINT_BUDGET_MS = 6
let paintFrame = 0

export function schedulePaint(sizeKey: string, run: () => void, alive: () => boolean): void {
  paintQueue.push({ sizeKey, run, alive })
  if (paintFrame) return
  paintFrame = requestAnimationFrame(pumpPaint)
}

function pumpPaint(): void {
  paintFrame = 0
  const started = performance.now()
  let count = 0

  while (
    paintQueue.length > 0 &&
    count < PAINT_MAX_PER_FRAME &&
    performance.now() - started < PAINT_BUDGET_MS
  ) {
    // 丢弃已卸载/已过期的任务
    while (paintQueue.length > 0 && !paintQueue[0].alive()) paintQueue.shift()
    if (paintQueue.length === 0) break

    // 优先处理与当前离屏缓冲同尺寸的任务，减少 resize
    const current = getRenderer()?.canvasSizeKey
    let idx = 0
    if (current) {
      const i = paintQueue.findIndex((j) => j.alive() && j.sizeKey === current)
      if (i >= 0) idx = i
    }
    const [job] = paintQueue.splice(idx, 1)
    if (!job.alive()) continue
    try {
      job.run()
    } catch (e) {
      logError(`绘制缩略图失败：${e instanceof Error ? e.message : String(e)}`)
    }
    count++
  }

  if (paintQueue.length > 0) paintFrame = requestAnimationFrame(pumpPaint)
}
