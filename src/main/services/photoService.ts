import sharp from 'sharp'
import exifr from 'exifr'
import type { PhotoExif, PhotoMeta, PhotoSort } from '@shared/types'
import { getDb } from '../db'

export const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'tif', 'tiff', 'png', 'webp'])
export const UNSUPPORTED_HINTS = new Set(['heic', 'heif', 'raw', 'cr2', 'cr3', 'nef', 'arw', 'dng'])
export const LUT_EXTENSIONS = new Set(['cube', '3dl'])

export interface PreviewBuffer {
  width: number
  height: number
  /** RGBA8 */
  data: Buffer
}

const previewCache = new Map<string, PreviewBuffer>()
const PREVIEW_CACHE_LIMIT = 24

/**
 * 解码为 sRGB 的 RGBA8 原始像素。
 * 必须走 toColourspace('srgb')：带 AdobeRGB/ProPhoto ICC 的 JPEG 若当 sRGB 处理会整体偏色。
 */
export async function decodePreview(absPath: string, maxSize: number): Promise<PreviewBuffer> {
  const key = `${absPath}@${maxSize}`
  const hit = previewCache.get(key)
  if (hit) {
    previewCache.delete(key)
    previewCache.set(key, hit)
    return hit
  }

  const { data, info } = await sharp(absPath)
    .rotate() // 按 EXIF 方向摆正
    .toColourspace('srgb')
    .resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const out: PreviewBuffer = { width: info.width, height: info.height, data }
  previewCache.set(key, out)
  while (previewCache.size > PREVIEW_CACHE_LIMIT) {
    const oldest = previewCache.keys().next().value as string
    previewCache.delete(oldest)
  }
  return out
}

export async function readImageSize(
  absPath: string
): Promise<{ width: number; height: number } | null> {
  try {
    const meta = await sharp(absPath).metadata()
    if (!meta.width || !meta.height) return null
    // EXIF 方向 5-8 表示旋转 90°，宽高互换
    const rotated = (meta.orientation ?? 1) >= 5
    return rotated
      ? { width: meta.height, height: meta.width }
      : { width: meta.width, height: meta.height }
  } catch {
    return null
  }
}

export async function readExif(absPath: string): Promise<PhotoExif | undefined> {
  try {
    const raw = (await exifr.parse(absPath, {
      pick: ['Make', 'Model', 'LensModel', 'DateTimeOriginal', 'CreateDate']
    })) as Record<string, unknown> | undefined
    if (!raw) return undefined
    const camera = [raw.Make, raw.Model]
      .filter((v) => typeof v === 'string' && v.trim().length > 0)
      .join(' ')
      .trim()
    const lens = typeof raw.LensModel === 'string' ? raw.LensModel : undefined
    const date = raw.DateTimeOriginal ?? raw.CreateDate
    const takenAt = date instanceof Date ? date.toISOString() : undefined
    if (!camera && !lens && !takenAt) return undefined
    return { camera: camera || undefined, lens, takenAt }
  } catch {
    return undefined
  }
}

/* ------------------------------------------------------------------ */
/* 查询                                                               */
/* ------------------------------------------------------------------ */

interface PhotoRow {
  id: number
  root_id: number
  path: string
  dir_path: string
  name: string
  ext: string
  mtime: number
  size: number
  width: number | null
  height: number | null
  exif: string | null
}

export function listPhotos(opts: {
  dirPath?: string
  recursive?: boolean
  sort?: PhotoSort
}): PhotoMeta[] {
  const db = getDb()
  const where: string[] = []
  const params: unknown[] = []

  if (opts.dirPath) {
    if (opts.recursive) {
      // 用 '!' 作为 LIKE 转义符：Windows 路径里的反斜杠不是 LIKE 元字符，无需转义
      where.push("(p.dir_path = ? OR p.dir_path LIKE ? ESCAPE '!')")
      params.push(opts.dirPath, `${escapeLike(opts.dirPath)}${sep()}%`)
    } else {
      where.push('p.dir_path = ?')
      params.push(opts.dirPath)
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  let orderSql = 'ORDER BY p.name COLLATE NOCASE ASC'
  if (opts.sort === 'takenAt') {
    // EXIF JSON 中的 takenAt 不可直接排序，退化到 mtime（拍摄时间与文件时间同源的场景足够用）
    orderSql = 'ORDER BY p.mtime ASC'
  } else if (opts.sort === 'addedAt') {
    orderSql = 'ORDER BY p.indexed_at DESC'
  }

  const rows = db
    .prepare(`SELECT * FROM photo p ${whereSql} ${orderSql}`)
    .all(...params) as PhotoRow[]

  return rows.map(rowToPhoto)
}

export function getPhoto(id: number): PhotoMeta | null {
  const row = getDb().prepare('SELECT * FROM photo WHERE id = ?').get(id) as PhotoRow | undefined
  return row ? rowToPhoto(row) : null
}

function rowToPhoto(r: PhotoRow): PhotoMeta {
  return {
    id: r.id,
    rootId: r.root_id,
    path: r.path,
    dirPath: r.dir_path,
    name: r.name,
    width: r.width ?? 0,
    height: r.height ?? 0,
    mtime: r.mtime,
    size: r.size,
    exif: r.exif ? (JSON.parse(r.exif) as PhotoExif) : undefined
  }
}

function sep(): string {
  return process.platform === 'win32' ? '\\' : '/'
}

function escapeLike(s: string): string {
  return s.replace(/[!%_]/g, (m) => `!${m}`)
}
