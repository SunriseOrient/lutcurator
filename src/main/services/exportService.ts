import sharp from 'sharp'
import { promises as fs } from 'node:fs'
import { join, extname, basename } from 'node:path'
import type { ExportRequest, ExportOptions, PhotoMeta } from '@shared/types'
import { buildExportFileName, sanitizeFileName } from '@shared/naming'
import { readSharpExif, readSharpExifBuffer, type SharpExif } from './exifWrite'
import { getDb } from '../db'
import { getLutMeta, getLutData } from './lutService'
import { listPhotos, getPhoto } from './photoService'
import { toSampler } from './lutApply'
import { getLutPool, type LutWorkerPool } from './lutPool'
import { isCancelled, reportProgress, type TaskLike } from './taskCenter'

type Task = TaskLike

export interface ExportOutcome {
  done: number
  failed: number
  skipped: number
  errors: string[]
}

export function resolveTargets(req: ExportRequest): PhotoMeta[] {
  switch (req.range) {
    case 'single': {
      const id = req.photoIds?.[0]
      if (id == null) throw new Error('single 范围缺少 photoIds')
      const p = getPhoto(id)
      if (!p) throw new Error(`照片不存在：${id}`)
      return [p]
    }
    case 'byDir': {
      if (!req.dirPath) throw new Error('byDir 范围缺少 dirPath')
      return listPhotos({ dirPath: req.dirPath, recursive: true })
    }
    case 'manual': {
      const ids = req.photoIds ?? []
      const list: PhotoMeta[] = []
      for (const id of ids) {
        const p = getPhoto(id)
        if (p) list.push(p)
      }
      return list
    }
    case 'byFilter':
    default: {
      const ids = req.photoIds ?? []
      const list: PhotoMeta[] = []
      for (const id of ids) {
        const p = getPhoto(id)
        if (p) list.push(p)
      }
      return list
    }
  }
}

export async function runExport(task: Task, req: ExportRequest): Promise<ExportOutcome> {
  const outcome: ExportOutcome = { done: 0, failed: 0, skipped: 0, errors: [] }

  const lutMeta = getLutMeta(req.lutId)
  if (!lutMeta) throw new Error(`LUT 不存在：${req.lutId}`)
  if (lutMeta.status !== 'valid') throw new Error(`LUT 不可用（${lutMeta.status}）`)

  const targets = resolveTargets(req)
  task.total = targets.length
  if (targets.length === 0) throw new Error('没有匹配的照片')

  await fs.mkdir(req.outputDir, { recursive: true })

  const lutData = await getLutData(req.lutId)
  const sampler = toSampler({
    size: lutData.size,
    domainMin: lutData.domainMin,
    domainMax: lutData.domainMax,
    data: lutData.data
  })
  // LUT id + 内容哈希：worker 侧按此缓存，同一次导出只传一次 LUT 数据
  const lutKey = `${lutMeta.id}:${lutMeta.hash}`

  const lutSlug = sanitize(lutMeta.name)
  const usedNames = new Set<string>()
  const pool = getLutPool()

  // 多张照片同时流水：一张在 worker 里算 LUT 时，另一张可以在 native 线程池里
  // 解码 / 编码。并发上限同时受 worker 数与内存（每张全分辨率 RGBA ~100MB）约束。
  const concurrency = Math.max(1, Math.min(3, pool.size, targets.length))
  let nextIndex = 0

  const workerLoop = async (): Promise<void> => {
    while (!isCancelled(task)) {
      const idx = nextIndex++
      if (idx >= targets.length) return
      const photo = targets[idx]
      reportProgress(task, photo.name)
      try {
        await exportOne(photo, req, sampler, lutKey, lutSlug, idx + 1, usedNames, outcome, pool)
      } catch (e) {
        outcome.failed++
        if (outcome.errors.length < 20) {
          outcome.errors.push(`${photo.name}：${e instanceof Error ? e.message : String(e)}`)
        }
      }
      task.done++
    }
  }

  await Promise.all(Array.from({ length: concurrency }, workerLoop))

  return outcome
}

async function exportOne(
  photo: PhotoMeta,
  req: ExportRequest,
  sampler: ReturnType<typeof toSampler>,
  lutKey: string,
  lutSlug: string,
  index: number,
  usedNames: Set<string>,
  outcome: ExportOutcome,
  pool: LutWorkerPool
): Promise<void> {
  const opts = req.options
  const targetName = buildFileName(photo, req.options.nameTemplate, lutSlug, index)
  const finalPath = await uniquePath(join(req.outputDir, targetName), opts.overwrite, usedNames)

  if (finalPath === null) {
    outcome.skipped++
    return
  }

  // 同一个 sharp 实例先读元数据再解码：旧实现为了 metadata / EXIF / 像素
  // 把文件打开了三次。failOn: 'none' 让尾部截断的 JPEG 也能导出，
  // 否则这类文件会整张失败。
  const image = sharp(photo.path, { failOn: 'none' })
  const srcMeta = await image.metadata()
  let srcExif: SharpExif | null = null
  if (opts.keepExif) {
    srcExif = srcMeta.exif
      ? await readSharpExifBuffer(srcMeta.exif)
      : await readSharpExif(photo.path)
  }

  // sRGB + EXIF 方向校正 → RGBA8 原始像素
  const { data, info } = await image
    .rotate()
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const graded = await pool.grade(
    new Uint8Array(data),
    info.width,
    info.height,
    sampler,
    opts.intensity,
    lutKey
  )

  let pipe = sharp(Buffer.from(graded.buffer, graded.byteOffset, graded.byteLength), {
    raw: { width: info.width, height: info.height, channels: 4 }
  })

  if (srcExif) {
    // 结构化复制 EXIF；方向已在解码时应用，输出标记为 1
    pipe = pipe.withMetadata({ orientation: 1 })
    pipe = pipe.withExif(srcExif as never)
  } else {
    pipe = pipe.withMetadata({ orientation: 1 })
  }
  if (opts.keepIcc && srcMeta.icc) {
    pipe = pipe.withIccProfile(srcMeta.icc as never)
  }

  switch (opts.format) {
    case 'png':
      pipe = pipe.png({ compressionLevel: 6 })
      break
    case 'tiff':
      pipe = pipe.tiff({ compression: 'lzw' })
      break
    default:
      pipe = pipe.jpeg({ quality: clampQuality(opts.quality), mozjpeg: false })
      break
  }

  const buf = await pipe.toBuffer()

  const tmp = join(req.outputDir, `.lutelier-tmp-${process.pid}-${Date.now()}-${index}`)
  await fs.writeFile(tmp, buf)

  if (opts.overwrite === 'replace') {
    await fs.rm(finalPath, { force: true })
  }
  await fs.rename(tmp, finalPath)
  outcome.done++
}

/* ------------------------------------------------------------------ */
/* 命名                                                               */
/* ------------------------------------------------------------------ */

export function buildFileName(
  photo: PhotoMeta,
  template: string,
  lutSlug: string,
  index: number
): string {
  return buildExportFileName(photo.name, template, lutSlug, index)
}

async function existsOnDisk(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/**
 * 返回 null 表示按「跳过」策略放弃该文件。
 * 名称在 await 之前先同步占用，避免并发导出时两张照片抢到同一个文件名。
 */
async function uniquePath(
  desired: string,
  policy: ExportOptions['overwrite'],
  usedNames: Set<string>
): Promise<string | null> {
  const key = desired.toLowerCase()
  const reserved = usedNames.has(key)
  if (!reserved) {
    usedNames.add(key)
    // 异步探测：输出目录可能也在网络盘上，existsSync 会阻塞主进程
    if (!(await existsOnDisk(desired))) return desired
  }
  if (policy === 'skip') return null
  // 仅覆盖磁盘上的同名文件；同一批次内重名仍走编号，避免并发写同一路径
  if (policy === 'replace' && !reserved) return desired

  const ext = extname(desired)
  const stem = desired.slice(0, desired.length - ext.length)
  let k = 1
  for (;;) {
    const candidate = `${stem}_${k}${ext}`
    const candidateKey = candidate.toLowerCase()
    if (!usedNames.has(candidateKey)) {
      usedNames.add(candidateKey)
      if (!(await existsOnDisk(candidate))) return candidate
    }
    k++
  }
}

export const sanitize = sanitizeFileName

function clampQuality(q: number): number {
  if (!Number.isFinite(q)) return 90
  return Math.min(100, Math.max(1, Math.round(q)))
}

export function lutUsageCount(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS c FROM lut').get() as { c: number }
  return row.c
}
