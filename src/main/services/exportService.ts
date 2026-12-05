import sharp from 'sharp'
import { promises as fs, existsSync } from 'node:fs'
import { join, extname, basename } from 'node:path'
import type { ExportRequest, ExportOptions, PhotoMeta } from '@shared/types'
import { buildExportFileName, sanitizeFileName } from '@shared/naming'
import { readSharpExif } from './exifWrite'
import { getDb } from '../db'
import { getLutMeta, getLutData } from './lutService'
import { listPhotos, getPhoto } from './photoService'
import { applyLutRgba8, toSampler } from './lutApply'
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

  const lutData = getLutData(req.lutId)
  const sampler = toSampler({
    size: lutData.size,
    domainMin: lutData.domainMin,
    domainMax: lutData.domainMax,
    data: lutData.data
  })

  const lutSlug = sanitize(lutMeta.name)
  const usedNames = new Set<string>()

  for (let idx = 0; idx < targets.length; idx++) {
    if (isCancelled(task)) break
    const photo = targets[idx]
    reportProgress(task, photo.name)

    try {
      await exportOne(photo, req, sampler, lutSlug, idx + 1, usedNames, outcome)
    } catch (e) {
      outcome.failed++
      if (outcome.errors.length < 20) {
        outcome.errors.push(`${photo.name}：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    task.done++
  }

  return outcome
}

async function exportOne(
  photo: PhotoMeta,
  req: ExportRequest,
  sampler: ReturnType<typeof toSampler>,
  lutSlug: string,
  index: number,
  usedNames: Set<string>,
  outcome: ExportOutcome
): Promise<void> {
  const opts = req.options
  const targetName = buildFileName(photo, req.options.nameTemplate, lutSlug, index)
  const finalPath = uniquePath(join(req.outputDir, targetName), opts.overwrite, usedNames)

  if (finalPath === null) {
    outcome.skipped++
    return
  }

  const srcMeta = await sharp(photo.path).metadata()
  const srcExif = opts.keepExif ? await readSharpExif(photo.path) : null

  // sRGB + EXIF 方向校正 → RGBA8 原始像素
  const { data, info } = await sharp(photo.path)
    .rotate()
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const graded = applyLutRgba8(new Uint8Array(data), info.width, info.height, sampler, opts.intensity)

  let pipe = sharp(graded, {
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

/** 返回 null 表示按「跳过」策略放弃该文件 */
function uniquePath(
  desired: string,
  policy: ExportOptions['overwrite'],
  usedNames: Set<string>
): string | null {
  const key = desired.toLowerCase()
  if (!usedNames.has(key) && !existsSync(desired)) {
    usedNames.add(key)
    return desired
  }
  if (policy === 'skip') return null
  if (policy === 'replace') {
    usedNames.add(key)
    return desired
  }
  // increment
  const ext = extname(desired)
  const stem = desired.slice(0, desired.length - ext.length)
  let k = 1
  let candidate = `${stem}_${k}${ext}`
  while (existsSync(candidate) || usedNames.has(candidate.toLowerCase())) {
    k++
    candidate = `${stem}_${k}${ext}`
  }
  usedNames.add(candidate.toLowerCase())
  return candidate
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
