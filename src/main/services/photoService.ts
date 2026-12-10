import sharp from 'sharp'
import exifr from 'exifr'
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { join, normalize } from 'node:path'
import { app } from 'electron'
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

/* ------------------------------------------------------------------ */
/* 磁盘缩略图缓存                                                       */
/*                                                                     */
/* 照片常放在 NAS 上，每次滚动 / 重启都从网络盘解码原图代价很高。          */
/* 首次解码后把无损 WebP 存到本地 userData，之后直接读本地文件；           */
/* 网格预览把编码图直接经 IPC 交给渲染进程，省掉 1–4MB 原始像素的复制。     */
/* ------------------------------------------------------------------ */

const DISK_CACHE_LIMIT = 1024
const DISK_CACHE_DIR = 'preview-cache'
const DISK_CACHE_VERSION = 'v1'
/** 缓存目录总量上限（超出后按 mtime 淘汰） */
const DISK_CACHE_CAP_BYTES = 1.5 * 1024 * 1024 * 1024
const CLEANUP_EVERY_WRITES = 500

let diskDirReady = false
let cleanupRunning = false
let writesSinceCleanup = 0
const fileJobs = new Map<string, Promise<string>>()

/** 缓存生成（解码 + 无损 WebP 编码）限制并发，避免滚动时把 CPU 打满 */
const MAX_GENERATIONS = 3
let generating = 0
const genWaiters: Array<() => void> = []

async function withGenerationSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (generating >= MAX_GENERATIONS) {
    await new Promise<void>((resolve) => genWaiters.push(resolve))
  }
  generating++
  try {
    return await fn()
  } finally {
    generating--
    genWaiters.shift()?.()
  }
}

function previewCacheDir(): string {
  return join(app.getPath('userData'), DISK_CACHE_DIR)
}

async function ensureDiskDir(): Promise<string> {
  const dir = previewCacheDir()
  if (!diskDirReady) {
    await fsp.mkdir(dir, { recursive: true })
    diskDirReady = true
    // 启动时先清理一次历史缓存
    void cleanupDiskCache(dir)
  }
  return dir
}

export interface PreviewVersion {
  mtime: number
  size: number
}

/** 调用方通常能直接从数据库拿到 mtime/size，省掉一次网络盘 stat */
async function resolveVersion(
  absPath: string,
  version?: PreviewVersion
): Promise<PreviewVersion> {
  if (version) return version
  const st = await fsp.stat(absPath)
  return { mtime: Math.round(st.mtimeMs), size: st.size }
}

function cacheFileName(absPath: string, maxSize: number, v: PreviewVersion): string {
  const h = createHash('sha1')
    .update(`${DISK_CACHE_VERSION}|${absPath}|${v.mtime}|${v.size}|${maxSize}`)
    .digest('hex')
    .slice(0, 32)
  return `${h}.webp`
}

/** 确保本地无损 WebP 预览存在，返回其路径；并发请求合并 */
async function ensurePreviewFile(
  absPath: string,
  maxSize: number,
  version?: PreviewVersion
): Promise<string> {
  const v = await resolveVersion(absPath, version)
  const dir = await ensureDiskDir()
  const file = join(dir, cacheFileName(absPath, maxSize, v))

  const pending = fileJobs.get(file)
  if (pending) return pending

  const job = (async (): Promise<string> => {
    try {
      await fsp.access(file)
      return file
    } catch {
      // 未命中，生成
    }
    return withGenerationSlot(async () => {
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      try {
        const { data, info } = await sharp(absPath, { failOn: 'none' })
          .rotate() // 按 EXIF 方向摆正
          .toColourspace('srgb')
          .resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true })

        await sharp(data, {
          raw: { width: info.width, height: info.height, channels: 4 }
        })
          .webp({ lossless: true, effort: 2 })
          .toFile(tmp)
        await fsp.rename(tmp, file)

        writesSinceCleanup++
        if (writesSinceCleanup >= CLEANUP_EVERY_WRITES) {
          writesSinceCleanup = 0
          void cleanupDiskCache(dir)
        }
        return file
      } catch (e) {
        await fsp.rm(tmp, { force: true }).catch(() => {})
        throw e
      }
    })
  })()

  fileJobs.set(file, job)
  try {
    return await job
  } finally {
    fileJobs.delete(file)
  }
}

async function cleanupDiskCache(dir: string): Promise<void> {
  if (cleanupRunning) return
  cleanupRunning = true
  try {
    const names = await fsp.readdir(dir)
    const entries: Array<{ path: string; mtime: number; size: number }> = []
    let total = 0
    for (const name of names) {
      if (!name.endsWith('.webp')) continue
      const path = join(dir, name)
      try {
        const st = await fsp.stat(path)
        entries.push({ path, mtime: st.mtimeMs, size: st.size })
        total += st.size
      } catch {
        // 被并发删除
      }
    }
    if (total <= DISK_CACHE_CAP_BYTES) return
    entries.sort((a, b) => a.mtime - b.mtime)
    for (const e of entries) {
      if (total <= DISK_CACHE_CAP_BYTES) break
      await fsp.rm(e.path, { force: true }).catch(() => {})
      total -= e.size
    }
  } catch {
    // 清理失败不影响预览
  } finally {
    cleanupRunning = false
  }
}

/**
 * 解码为 sRGB 的 RGBA8 原始像素。
 * 必须走 toColourspace('srgb')：带 AdobeRGB/ProPhoto ICC 的 JPEG 若当 sRGB 处理会整体偏色。
 * 网格尺寸（≤1024）优先走本地无损 WebP 缓存，避免反复访问网络盘。
 */
export async function decodePreview(
  absPath: string,
  maxSize: number,
  version?: PreviewVersion
): Promise<PreviewBuffer> {
  const pool = poolFor(maxSize)
  const key = `${absPath}@${maxSize}`
  const hit = cacheGet(pool, key)
  if (hit) return hit

  if (maxSize <= DISK_CACHE_LIMIT) {
    const file = await ensurePreviewFile(absPath, maxSize, version)
    const { data, info } = await sharp(file)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const out: PreviewBuffer = { width: info.width, height: info.height, data }
    cacheSet(pool, key, out)
    return out
  }

  // failOn: 'none' —— NAS 上偶有尾部截断的 JPEG，libvips 默认会直接报
  // 「Invalid SOS parameters」放弃解码；容错模式下能解出绝大部分画面，
  // 对预览来说远好于显示「无法加载」
  const { data, info } = await sharp(absPath, { failOn: 'none' })
    .rotate()
    .toColourspace('srgb')
    .resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const out: PreviewBuffer = { width: info.width, height: info.height, data }
  cacheSet(pool, key, out)
  return out
}

/** 网格预览：返回本地无损 WebP 的编码字节（渲染进程用 ImageBitmap 直接上传） */
export async function readPreviewWebp(
  absPath: string,
  maxSize: number,
  version?: PreviewVersion
): Promise<Buffer> {
  const file = await ensurePreviewFile(absPath, maxSize, version)
  return fsp.readFile(file)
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

const EXIF_PICK = ['Make', 'Model', 'LensModel', 'DateTimeOriginal', 'CreateDate']

function toPhotoExif(raw: Record<string, unknown> | undefined | null): PhotoExif | undefined {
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
}

export async function readExif(absPath: string): Promise<PhotoExif | undefined> {
  try {
    const raw = (await exifr.parse(absPath, { pick: EXIF_PICK })) as
      | Record<string, unknown>
      | undefined
    return toPhotoExif(raw)
  } catch {
    return undefined
  }
}

/**
 * 一次 metadata() 同时取得宽高与 EXIF：扫描时每个文件因此少打开一次。
 * sharp 返回的 exif Buffer 带 "Exif\0\0" 前缀，exifr 需要剥掉后才能按 TIFF 解析。
 */
export async function readPhotoMeta(absPath: string): Promise<{
  width: number | null
  height: number | null
  exif?: PhotoExif
}> {
  try {
    const meta = await sharp(absPath).metadata()
    let width: number | null = null
    let height: number | null = null
    if (meta.width && meta.height) {
      const rotated = (meta.orientation ?? 1) >= 5
      width = rotated ? meta.height : meta.width
      height = rotated ? meta.width : meta.height
    }

    let exif: PhotoExif | undefined
    if (meta.exif && meta.exif.length > 6) {
      const payload =
        meta.exif[0] === 0x45 && meta.exif[1] === 0x78 && meta.exif[2] === 0x69
          ? meta.exif.subarray(6)
          : meta.exif
      try {
        exif = toPhotoExif(
          (await exifr.parse(payload, { pick: EXIF_PICK })) as Record<string, unknown> | undefined
        )
      } catch {
        // EXIF 解析失败不影响尺寸入库
      }
    }
    return { width, height, exif }
  } catch {
    return { width: null, height: null }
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
  rating: number
}

export function listPhotos(opts: {
  dirPath?: string
  recursive?: boolean
  sort?: PhotoSort
  /** 网格列表只需要展示字段；跳过 EXIF 可省掉逐行 JSON.parse 与跨进程传输 */
  lite?: boolean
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
  } else if (opts.sort === 'rating') {
    orderSql = 'ORDER BY p.rating DESC, p.name COLLATE NOCASE ASC'
  }

  // 显式列：避免 SELECT * 把无关列带进跨进程传输
  const base =
    'p.id, p.root_id, p.path, p.dir_path, p.name, p.ext, p.mtime, p.size, p.width, p.height, p.rating'
  const columns = opts.lite ? base : `${base}, p.exif`
  const rows = db
    .prepare(`SELECT ${columns} FROM photo p ${whereSql} ${orderSql}`)
    .all(...params) as PhotoRow[]

  return rows.map((r) => rowToPhoto(r, !opts.lite))
}

export function getPhoto(id: number): PhotoMeta | null {
  const row = getDb().prepare('SELECT * FROM photo WHERE id = ?').get(id) as PhotoRow | undefined
  return row ? rowToPhoto(row, true) : null
}

function rowToPhoto(r: PhotoRow, withExif: boolean): PhotoMeta {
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
    exif: withExif && r.exif ? (JSON.parse(r.exif) as PhotoExif) : undefined,
    rating: r.rating ?? 0
  }
}

/** 0–5 星；0 表示清除评分。支持多张照片批量设置。 */
export function setPhotoRating(photoIds: number[], rating: number): void {
  if (photoIds.length === 0) return
  const value = Math.min(5, Math.max(0, Math.round(rating)))
  const db = getDb()
  const update = db.prepare('UPDATE photo SET rating = ? WHERE id = ?')
  const tx = db.transaction(() => {
    for (const id of photoIds) update.run(value, id)
  })
  tx()
}

function sep(): string {
  return process.platform === 'win32' ? '\\' : '/'
}

function escapeLike(s: string): string {
  return s.replace(/[!%_]/g, (m) => `!${m}`)
}
