import { LutRenderer, type PhotoBucket } from './renderer'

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

function getRenderer(): LutRenderer | null {
  if (renderer) return renderer
  if (initFailed) return null
  try {
    offscreen = new OffscreenCanvas(GRID_TEXTURE_SIZE, GRID_TEXTURE_SIZE)
    renderer = new LutRenderer(offscreen)
    return renderer
  } catch (e) {
    console.error('WebGL2 初始化失败', e)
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
  bucket: PhotoBucket = 'grid'
): Promise<boolean> {
  const r = getRenderer()
  if (!r) return false
  const key = photoKey(photoId, size)
  if (photoLoaded.has(key) && r.hasPhoto(key, bucket)) return true

  const pending = photoPending.get(key)
  if (pending) return pending

  const task = withSlot(async () => {
    const res = await window.lutelier.photo.preview(photoId, size)
    if (!res.ok) throw new Error(res.message)
    // 渲染器可能已淘汰该纹理，但 ensure 时已确认 hasPhoto，无需重复上传
    getRenderer()!.uploadPhoto(key, res.data.width, res.data.height, res.data.data, bucket)
    photoLoaded.add(key)
    return true
  })
  photoPending.set(key, task)
  try {
    return await task
  } catch (e) {
    console.error('加载照片失败', photoId, e)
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
    console.error('加载 LUT 失败', lutId, e)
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
  const photoOk = await ensurePhoto(photoId, size)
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

  // 网格：固定画布 + 左下角 viewport，源矩形按画布高度换算
  const { vw, vh } = r.renderFixed(key, req.lutId, opts, req.width / req.height)
  const bmp = r.transferBitmap()
  ctx.clearRect(0, 0, req.width, req.height)
  ctx.drawImage(bmp, 0, r.canvasHeight - vh, vw, vh, 0, 0, req.width, req.height)
  bmp.close()
  return true
}
