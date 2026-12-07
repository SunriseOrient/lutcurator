import sharp from 'sharp'
import exifr from 'exifr'
import { normalize } from 'node:path'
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

/**
 * 预览缓存按「字节」计量而不是条数：对比弹窗用的 2048/3072 纹理单张就有
 * 16~38MB，按条数封顶很容易把主进程撑到 GB 级。网格与弹窗分两个池，
 * 避免弹窗大图把缩略图全部挤掉。
 */
interface CachePool {
  map: Map<string, PreviewBuffer>
  bytes: number
  limit: number
}

const GRID_CACHE_BYTES = 96 * 1024 * 1024
const MODAL_CACHE_BYTES = 192 * 1024 * 1024
/** 大于该尺寸视为弹窗用大图（网格最大 1024） */
const MODAL_SIZE_THRESHOLD = 1024

const gridCache: CachePool = { map: new Map(), bytes: 0, limit: GRID_CACHE_BYTES }
const modalCache: CachePool = { map: new Map(), bytes: 0, limit: MODAL_CACHE_BYTES }

function poolFor(maxSize: number): CachePool {
  return maxSize > MODAL_SIZE_THRESHOLD ? modalCache : gridCache
}

function cacheGet(pool: CachePool, key: string): PreviewBuffer | null {
  const hit = pool.map.get(key)
  if (!hit) return null
  // LRU：命中后移到末尾
  pool.map.delete(key)
  pool.map.set(key, hit)
  return hit
}

function cacheSet(pool: CachePool, key: string, value: PreviewBuffer): void {
  const old = pool.map.get(key)
  if (old) {
    pool.bytes -= old.data.length
    pool.map.delete(key)
  }
  pool.map.set(key, value)
  pool.bytes += value.data.length
  // 至少保留 1 条，避免单条就超过预算时把自己也淘汰掉
  while (pool.bytes > pool.limit && pool.map.size > 1) {
    const oldest = pool.map.keys().next().value as string
    const evicted = pool.map.get(oldest)
    pool.map.delete(oldest)
    if (evicted) pool.bytes -= evicted.data.length
  }
}

/**
 * 解码为 sRGB 的 RGBA8 原始像素。
 * 必须走 toColourspace('srgb')：带 AdobeRGB/ProPhoto ICC 的 JPEG 若当 sRGB 处理会整体偏色。
 */
export async function decodePreview(absPath: string, maxSize: number): Promise<PreviewBuffer> {
  const pool = poolFor(maxSize)
  const key = `${absPath}@${maxSize}`
  const hit = cacheGet(pool, key)
  if (hit) return hit

  const { data, info } = await sharp(absPath)
    .rotate() // 按 EXIF 方向摆正
    .toColourspace('srgb')
    .resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const out: PreviewBuffer = { width: info.width, height: info.height, data }
  cacheSet(pool, key, out)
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
    // 数据库里保存的是 OS 原生分隔符（Windows 为反斜杠），调用方可能传 '/'，
    // 统一 normalize 再比较，避免同一目录因分隔符不同查不到照片
    const dirPath = normalize(opts.dirPath)
    if (opts.recursive) {
      // 用 '!' 作为 LIKE 转义符：Windows 路径里的反斜杠不是 LIKE 元字符，无需转义
      where.push("(p.dir_path = ? OR p.dir_path LIKE ? ESCAPE '!')")
      params.push(dirPath, `${escapeLike(dirPath)}${sep()}%`)
    } else {
      where.push('p.dir_path = ?')
      params.push(dirPath)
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

  // 显式列：避免 SELECT * 把无关列带进跨进程传输
  const rows = db
    .prepare(
      `SELECT p.id, p.root_id, p.path, p.dir_path, p.name, p.ext, p.mtime, p.size,
              p.width, p.height, p.exif
       FROM photo p ${whereSql} ${orderSql}`
    )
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
