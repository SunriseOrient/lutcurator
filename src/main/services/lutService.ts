import { createHash } from 'node:crypto'
import { promises as fsp, type Stats } from 'node:fs'
import { basename, dirname, relative } from 'node:path'
import type Database from 'better-sqlite3'
import type { LutMeta, LutSort, LutData } from '@shared/types'
import { parseLut, ParseError, type ParsedLut } from '@shared/lut-format'
import { getDb } from '../db'
import {
  getLutPool,
  LutWorkerError,
  type ParsedLutFile,
  type ParsedLutSamples
} from './lutPool'

interface LutRow {
  id: number
  root_id: number
  name: string
  file_name: string
  path: string
  dir_name: string
  format: 'cube' | '3dl'
  size_n: number
  domain_min: string
  domain_max: string
  hash: string
  status: 'valid' | 'missing' | 'invalid'
  error: string | null
  sort_order: number
  created_at: number
  last_used_at: number | null
  mtime: number | null
  size: number | null
  rating: number
}

interface Stmts {
  byPath: Database.Statement
  updateMeta: Database.Statement
  update: Database.Statement
  insert: Database.Statement
  maxOrder: Database.Statement
}

const stmtCache = new WeakMap<object, Stmts>()

/** 预编译语句复用：扫描时每个文件都 prepare 一次会被放大成明显的开销 */
function stmts(): Stmts {
  const db = getDb()
  let s = stmtCache.get(db)
  if (!s) {
    s = {
      byPath: db.prepare('SELECT * FROM lut WHERE path = ?'),
      updateMeta: db.prepare('UPDATE lut SET mtime = ?, size = ? WHERE id = ?'),
      update: db.prepare(
        `UPDATE lut SET name=?, file_name=?, dir_name=?, format=?, size_n=?, domain_min=?,
          domain_max=?, hash=?, status='valid', error=NULL, warnings=?, mtime=?, size=? WHERE id=?`
      ),
      insert: db.prepare(
        `INSERT INTO lut (root_id, name, file_name, path, dir_name, format, size_n, domain_min,
          domain_max, hash, status, warnings, sort_order, created_at, mtime, size)
         VALUES (?,?,?,?,?,?,?,?,?,?,'valid',?,?,?,?,?)`
      ),
      maxOrder: db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM lut')
    }
    stmtCache.set(db, s)
  }
  return s
}

/* ------------------------------------------------------------------ */
/* 解析缓存（主进程内存 LRU）                                            */
/* ------------------------------------------------------------------ */

interface CacheEntry {
  hash: string
  samples: ParsedLutSamples
  bytes: number
}

/** 按字节封顶：65³ 的 LUT 单支就有 3.3MB Float32，按条数很容易吃满内存 */
const CACHE_BYTES = 64 * 1024 * 1024
const cache = new Map<number, CacheEntry>()
let cacheBytes = 0

/** 同一支 LUT 的并发请求合并，避免网络盘上重复读取与解析 */
const pendingLoads = new Map<number, Promise<ParsedLutSamples>>()

function cacheGet(lutId: number, hash: string): ParsedLutSamples | null {
  const hit = cache.get(lutId)
  if (!hit || hit.hash !== hash) return null
  // LRU：命中后移到末尾
  cache.delete(lutId)
  cache.set(lutId, hit)
  return hit.samples
}

function cacheDelete(lutId: number): void {
  const hit = cache.get(lutId)
  if (!hit) return
  cache.delete(lutId)
  cacheBytes -= hit.bytes
}

function cacheSet(lutId: number, hash: string, parsed: ParsedLutSamples): void {
  cacheDelete(lutId)
  const samples: ParsedLutSamples = {
    size: parsed.size,
    domainMin: parsed.domainMin,
    domainMax: parsed.domainMax,
    data: parsed.data
  }
  const bytes = samples.data.byteLength
  cache.set(lutId, { hash, samples, bytes })
  cacheBytes += bytes
  while (cacheBytes > CACHE_BYTES && cache.size > 1) {
    const oldest = cache.keys().next().value as number
    cacheDelete(oldest)
  }
}

/* ------------------------------------------------------------------ */
/* 入库                                                               */
/* ------------------------------------------------------------------ */

export interface IngestResult {
  action: 'added' | 'updated' | 'unchanged' | 'invalid' | 'missing'
  error?: string
}

export function hashContent(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, 32)
}

export async function ingestLutFile(
  rootId: number,
  rootPath: string,
  absPath: string
): Promise<IngestResult> {
  const db = getDb()
  const s = stmts()
  const existing = s.byPath.get(absPath) as LutRow | undefined
  const now = Date.now()

  // 必须走异步 fs：库常常放在网络盘（SMB）上，同步 stat 会串行等待每次往返，
  // 上千支 LUT 足以把主进程阻塞几十秒
  let stat: Stats
  try {
    stat = await fsp.stat(absPath)
  } catch {
    if (existing) {
      db.prepare("UPDATE lut SET status = 'missing' WHERE id = ?").run(existing.id)
      cacheDelete(existing.id)
      return { action: 'missing' }
    }
    return { action: 'missing' }
  }

  const mtime = Math.round(stat.mtimeMs)
  const fileSize = stat.size

  // 快速路径：mtime + size 未变就不读文件、不算哈希。
  // 大型 LUT 收藏每次扫描重读全部文件是启动慢的主要原因之一。
  if (
    existing &&
    existing.status !== 'missing' &&
    existing.mtime === mtime &&
    existing.size === fileSize
  ) {
    return { action: 'unchanged' }
  }

  const fileName = basename(absPath)
  const rel = relative(rootPath, dirname(absPath))
  const dirName = rel === '' || rel === '.' ? '' : rel.split(/[\\/]/).join(' / ')

  const markMissing = (): IngestResult => {
    if (existing) {
      db.prepare("UPDATE lut SET status = 'missing' WHERE id = ?").run(existing.id)
      cacheDelete(existing.id)
    }
    return { action: 'missing' }
  }

  let loaded: ParsedLutFile
  try {
    // 读取 + 哈希 + 解析全部在 worker：大文件 / 网络盘不会阻塞主进程
    loaded = await getLutPool().parse(absPath, fileName)
  } catch (e) {
    const workerErr = e instanceof LutWorkerError ? e : null
    if (workerErr?.stage === 'read') return markMissing()
    if (workerErr?.stage === 'parse') {
      const hash = workerErr.hash ?? existing?.hash ?? ''
      if (existing && hash && existing.hash === hash && existing.status === 'invalid') {
        s.updateMeta.run(mtime, fileSize, existing.id)
        return { action: 'unchanged' }
      }
      upsertInvalid(
        rootId,
        absPath,
        fileName,
        dirName,
        hash,
        workerErr.message,
        existing,
        now,
        mtime,
        fileSize
      )
      return { action: 'invalid', error: workerErr.message }
    }

    // worker 池不可用：退回主线程兜底（读文件仍是异步）
    let buf: Buffer
    try {
      buf = await fsp.readFile(absPath)
    } catch {
      return markMissing()
    }
    const hash = hashContent(buf)
    if (existing && existing.hash === hash && existing.status === 'valid') {
      s.updateMeta.run(mtime, fileSize, existing.id)
      return { action: 'unchanged' }
    }
    try {
      loaded = { hash, parsed: parseLut(buf.toString('utf8'), fileName) }
    } catch (e2) {
      const message = e2 instanceof ParseError ? e2.message : String(e2)
      upsertInvalid(rootId, absPath, fileName, dirName, hash, message, existing, now, mtime, fileSize)
      return { action: 'invalid', error: message }
    }
  }

  const { hash, parsed } = loaded
  if (existing && existing.hash === hash && existing.status === 'valid') {
    // 内容没变（例如只是 touch 过文件）：刷新元信息后跳过写入
    s.updateMeta.run(mtime, fileSize, existing.id)
    return { action: 'unchanged' }
  }

  const name = pickDisplayName(parsed.title, fileName)
  const warnings = parsed.warnings.join('\n')

  if (existing) {
    s.update.run(
      name,
      fileName,
      dirName,
      parsed.format,
      parsed.size,
      JSON.stringify(parsed.domainMin),
      JSON.stringify(parsed.domainMax),
      hash,
      warnings,
      mtime,
      fileSize,
      existing.id
    )
    cacheSet(existing.id, hash, parsed)
    return { action: 'updated' }
  }

  const maxOrder = (s.maxOrder.get() as { m: number }).m

  const info = s.insert.run(
    rootId,
    name,
    fileName,
    absPath,
    dirName,
    parsed.format,
    parsed.size,
    JSON.stringify(parsed.domainMin),
    JSON.stringify(parsed.domainMax),
    hash,
    warnings,
    maxOrder + 1,
    now,
    mtime,
    fileSize
  )

  cacheSet(Number(info.lastInsertRowid), hash, parsed)
  return { action: 'added' }
}

function upsertInvalid(
  rootId: number,
  absPath: string,
  fileName: string,
  dirName: string,
  hash: string,
  error: string,
  existing: LutRow | undefined,
  now: number,
  mtime: number,
  fileSize: number
): void {
  const db = getDb()
  if (existing) {
    db.prepare(
      "UPDATE lut SET status='invalid', error=?, hash=?, file_name=?, dir_name=?, mtime=?, size=? WHERE id=?"
    ).run(error, hash, fileName, dirName, mtime, fileSize, existing.id)
    cacheDelete(existing.id)
  } else {
    db.prepare(
      `INSERT INTO lut (root_id, name, file_name, path, dir_name, format, size_n, domain_min,
        domain_max, hash, status, error, sort_order, created_at, mtime, size)
       VALUES (?,?,?,?,?,'cube',0,'[0,0,0]','[1,1,1]',?,'invalid',?,?,?,?,?)`
    ).run(rootId, stripExt(fileName), fileName, absPath, dirName, hash, error, 0, now, mtime, fileSize)
  }
}

/* ------------------------------------------------------------------ */
/* 查询                                                               */
/* ------------------------------------------------------------------ */

export function listLuts(opts: { rootId?: number; tagIds?: number[]; sort?: LutSort }): LutMeta[] {
  const db = getDb()
  const where: string[] = []
  const params: unknown[] = []

  if (opts.rootId != null) {
    where.push('l.root_id = ?')
    params.push(opts.rootId)
  }
  if (opts.tagIds && opts.tagIds.length > 0) {
    const ph = opts.tagIds.map(() => '?').join(',')
    where.push(`l.id IN (SELECT lut_id FROM lut_tag WHERE tag_id IN (${ph}))`)
    params.push(...opts.tagIds)
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const orderSql = orderBy(opts.sort ?? 'name')

  // 标签用相关子查询聚合（走 lut_tag 主键索引），避免每次全表扫 lut_tag
  const rows = db
    .prepare(
      `SELECT l.*,
              (SELECT group_concat(lt.tag_id) FROM lut_tag lt WHERE lt.lut_id = l.id) AS tag_ids
       FROM lut l ${whereSql} ${orderSql}`
    )
    .all(...params) as Array<LutRow & { tag_ids: string | null }>

  return dedupeNames(
    rows.map((r) =>
      rowToMeta(
        r,
        r.tag_ids ? r.tag_ids.split(',').map((v) => Number(v)) : []
      )
    )
  )
}

/**
 * 同一收藏里常有多支 LUT 共用同一个 TITLE（例如导出工具统一写了
 * "Generated by Resolve"）。展示时对重名项改用文件名，仍冲突则追加所在子目录。
 * 只影响展示，不改数据库。
 */
function dedupeNames(list: LutMeta[]): LutMeta[] {
  const counts = new Map<string, number>()
  for (const l of list) counts.set(l.name, (counts.get(l.name) ?? 0) + 1)

  const seen = new Map<string, number>()
  return list.map((l) => {
    let name = l.name
    if ((counts.get(l.name) ?? 0) > 1) {
      name = stripExt(l.fileName)
      if (l.dirName) {
        const key = `${name}@@${l.dirName}`
        if ((seen.get(name) ?? 0) > 0 || (counts.get(name) ?? 0) > 0) name = `${name} · ${l.dirName}`
        seen.set(key, 1)
      }
      const n = (seen.get(name) ?? 0) + 1
      seen.set(name, n)
      if (n > 1) name = `${name} (${n})`
    }
    return name === l.name ? l : { ...l, name }
  })
}

function orderBy(sort: LutSort): string {
  switch (sort) {
    case 'createdAt':
      return 'ORDER BY l.created_at DESC'
    case 'lastUsedAt':
      return 'ORDER BY l.last_used_at DESC NULLS LAST, l.name ASC'
    case 'custom':
      return 'ORDER BY l.sort_order ASC'
    case 'rating':
      return 'ORDER BY l.rating DESC, l.name COLLATE NOCASE ASC'
    default:
      return 'ORDER BY l.name COLLATE NOCASE ASC'
  }
}

function rowToMeta(r: LutRow, tagIds: number[]): LutMeta {
  return {
    id: r.id,
    rootId: r.root_id,
    name: r.name,
    fileName: r.file_name,
    path: r.path,
    dirName: r.dir_name,
    format: r.format,
    size: r.size_n,
    domainMin: JSON.parse(r.domain_min) as [number, number, number],
    domainMax: JSON.parse(r.domain_max) as [number, number, number],
    hash: r.hash,
    status: r.status,
    error: r.error ?? undefined,
    tagIds,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    rating: r.rating ?? 0
  }
}

export function getLutMeta(lutId: number): LutMeta | null {
  const db = getDb()
  const row = db.prepare('SELECT * FROM lut WHERE id = ?').get(lutId) as LutRow | undefined
  if (!row) return null
  const tagIds = (
    db.prepare('SELECT tag_id FROM lut_tag WHERE lut_id = ?').all(lutId) as Array<{ tag_id: number }>
  ).map((t) => t.tag_id)
  return rowToMeta(row, tagIds)
}

/** 按需解析并返回 LUT 浮点数据（带内存缓存）。网络盘上读取必须异步。 */
export async function getLutData(lutId: number): Promise<LutData> {
  const db = getDb()
  const row = db.prepare('SELECT * FROM lut WHERE id = ?').get(lutId) as LutRow | undefined
  if (!row) throw new Error(`LUT 不存在：${lutId}`)
  if (row.status !== 'valid') throw new Error(`LUT 不可用（${row.status}）`)

  let samples = cacheGet(lutId, row.hash)
  if (!samples) {
    const pending = pendingLoads.get(lutId)
    if (pending) {
      samples = await pending
    } else {
      const task = (async (): Promise<ParsedLutSamples> => {
        let parsed: ParsedLut
        try {
          // 网络盘读取 + 大文本解析都在 worker 里完成，主进程保持响应
          parsed = (await getLutPool().parse(row.path, row.file_name)).parsed
        } catch (e) {
          // 真实的读取/解析错误直接抛出；仅 worker 不可用时才回退主线程
          if (e instanceof LutWorkerError && e.stage) throw e
          const buf = await fsp.readFile(row.path)
          parsed = parseLut(buf.toString('utf8'), row.file_name)
        }
        cacheSet(lutId, row.hash, parsed)
        return parsed
      })()
      pendingLoads.set(lutId, task)
      try {
        samples = await task
      } finally {
        pendingLoads.delete(lutId)
      }
    }
  }

  // Float32Array → 独立 ArrayBuffer（避免共享底层 buffer 被复用）
  const copy = new Float32Array(samples.data)
  return {
    lutId,
    size: samples.size,
    domainMin: samples.domainMin,
    domainMax: samples.domainMax,
    data: copy.buffer
  }
}

export function renameLut(lutId: number, name: string): void {
  getDb().prepare('UPDATE lut SET name = ? WHERE id = ?').run(name.trim() || `LUT ${lutId}`, lutId)
}

export function touchLut(lutId: number): void {
  getDb().prepare('UPDATE lut SET last_used_at = ? WHERE id = ?').run(Date.now(), lutId)
}

/** 0–5 星；0 表示清除评分 */
export function setLutRating(lutId: number, rating: number): void {
  const value = Math.min(5, Math.max(0, Math.round(rating)))
  getDb().prepare('UPDATE lut SET rating = ? WHERE id = ?').run(value, lutId)
}

export function setLutTags(lutId: number, tagIds: number[]): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM lut_tag WHERE lut_id = ?').run(lutId)
    const ins = db.prepare('INSERT OR IGNORE INTO lut_tag (lut_id, tag_id) VALUES (?, ?)')
    for (const t of tagIds) ins.run(lutId, t)
  })
  tx()
}

export function invalidateCache(lutId: number): void {
  cacheDelete(lutId)
}

function stripExt(fileName: string): string {
  const i = fileName.lastIndexOf('.')
  return i > 0 ? fileName.slice(0, i) : fileName
}

/** 导出工具自动写入的通用 TITLE，不具备辨识度，改用文件名 */
const GENERIC_TITLE = /^(generated by|lut ?generator|untitled|new ?lut)$/i

export function pickDisplayName(title: string | undefined, fileName: string): string {
  const t = title?.trim()
  const stem = stripExt(fileName)
  if (!t) return stem
  if (GENERIC_TITLE.test(t)) return stem
  return t
}
