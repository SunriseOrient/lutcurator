import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, relative } from 'node:path'
import type { LutMeta, LutSort, LutData } from '@shared/types'
import { parseLut, ParseError, type ParsedLut } from '@shared/lut-format'
import { getDb } from '../db'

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
}

/* ------------------------------------------------------------------ */
/* 解析缓存（主进程内存 LRU）                                            */
/* ------------------------------------------------------------------ */

interface CacheEntry {
  hash: string
  parsed: ParsedLut
}

const CACHE_LIMIT = 12
const cache = new Map<number, CacheEntry>()

function cacheGet(lutId: number, hash: string): ParsedLut | null {
  const hit = cache.get(lutId)
  if (!hit || hit.hash !== hash) return null
  // LRU：命中后移到末尾
  cache.delete(lutId)
  cache.set(lutId, hit)
  return hit.parsed
}

function cacheSet(lutId: number, hash: string, parsed: ParsedLut): void {
  cache.delete(lutId)
  cache.set(lutId, { hash, parsed })
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value as number
    cache.delete(oldest)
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

export function ingestLutFile(rootId: number, rootPath: string, absPath: string): IngestResult {
  const db = getDb()
  const existing = db.prepare('SELECT * FROM lut WHERE path = ?').get(absPath) as LutRow | undefined
  const now = Date.now()

  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(absPath)
  } catch {
    if (existing) {
      db.prepare("UPDATE lut SET status = 'missing' WHERE id = ?").run(existing.id)
      cache.delete(existing.id)
      return { action: 'missing' }
    }
    return { action: 'missing' }
  }

  let buf: Buffer
  try {
    buf = readFileSync(absPath)
  } catch {
    if (existing) {
      db.prepare("UPDATE lut SET status = 'missing' WHERE id = ?").run(existing.id)
      cache.delete(existing.id)
      return { action: 'missing' }
    }
    return { action: 'missing' }
  }

  const hash = hashContent(buf)
  if (existing && existing.hash === hash && existing.status === 'valid') {
    return { action: 'unchanged' }
  }

  const fileName = basename(absPath)
  const rel = relative(rootPath, dirname(absPath))
  const dirName = rel === '' || rel === '.' ? '' : rel.split(/[\\/]/).join(' / ')

  let parsed: ParsedLut
  try {
    parsed = parseLut(buf.toString('utf8'), fileName)
  } catch (e) {
    const message = e instanceof ParseError ? e.message : String(e)
    upsertInvalid(rootId, absPath, fileName, dirName, hash, message, existing, now)
    return { action: 'invalid', error: message }
  }

  const name = pickDisplayName(parsed.title, fileName)
  const warnings = parsed.warnings.join('\n')

  if (existing) {
    db.prepare(
      `UPDATE lut SET name=?, file_name=?, dir_name=?, format=?, size_n=?, domain_min=?,
        domain_max=?, hash=?, status='valid', error=NULL, warnings=? WHERE id=?`
    ).run(
      name,
      fileName,
      dirName,
      parsed.format,
      parsed.size,
      JSON.stringify(parsed.domainMin),
      JSON.stringify(parsed.domainMax),
      hash,
      warnings,
      existing.id
    )
    cacheSet(existing.id, hash, parsed)
    return { action: 'updated' }
  }

  const maxOrder = (
    db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM lut').get() as { m: number }
  ).m

  const info = db
    .prepare(
      `INSERT INTO lut (root_id, name, file_name, path, dir_name, format, size_n, domain_min,
        domain_max, hash, status, warnings, sort_order, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,'valid',?,?,?)`
    )
    .run(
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
      now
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
  now: number
): void {
  const db = getDb()
  if (existing) {
    db.prepare(
      "UPDATE lut SET status='invalid', error=?, hash=?, file_name=?, dir_name=? WHERE id=?"
    ).run(error, hash, fileName, dirName, existing.id)
    cache.delete(existing.id)
  } else {
    db.prepare(
      `INSERT INTO lut (root_id, name, file_name, path, dir_name, format, size_n, domain_min,
        domain_max, hash, status, error, sort_order, created_at)
       VALUES (?,?,?,?,?,'cube',0,'[0,0,0]','[1,1,1]',?,'invalid',?,?,?)`
    ).run(rootId, stripExt(fileName), fileName, absPath, dirName, hash, error, 0, now)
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

  const rows = db
    .prepare(`SELECT l.* FROM lut l ${whereSql} ${orderSql}`)
    .all(...params) as LutRow[]

  const tagRows = db.prepare('SELECT lut_id, tag_id FROM lut_tag').all() as Array<{
    lut_id: number
    tag_id: number
  }>
  const tagMap = new Map<number, number[]>()
  for (const t of tagRows) {
    const list = tagMap.get(t.lut_id) ?? []
    list.push(t.tag_id)
    tagMap.set(t.lut_id, list)
  }

  return dedupeNames(rows.map((r) => rowToMeta(r, tagMap.get(r.id) ?? [])))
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
    lastUsedAt: r.last_used_at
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

/** 按需解析并返回 LUT 浮点数据（带内存缓存） */
export function getLutData(lutId: number): LutData {
  const db = getDb()
  const row = db.prepare('SELECT * FROM lut WHERE id = ?').get(lutId) as LutRow | undefined
  if (!row) throw new Error(`LUT 不存在：${lutId}`)
  if (row.status !== 'valid') throw new Error(`LUT 不可用（${row.status}）`)

  let parsed = cacheGet(lutId, row.hash)
  if (!parsed) {
    const buf = readFileSync(row.path)
    parsed = parseLut(buf.toString('utf8'), row.file_name)
    cacheSet(lutId, row.hash, parsed)
  }

  // Float32Array → 独立 ArrayBuffer（避免共享底层 buffer 被复用）
  const copy = new Float32Array(parsed.data)
  return {
    lutId,
    size: parsed.size,
    domainMin: parsed.domainMin,
    domainMax: parsed.domainMax,
    data: copy.buffer
  }
}

export function renameLut(lutId: number, name: string): void {
  getDb().prepare('UPDATE lut SET name = ? WHERE id = ?').run(name.trim() || `LUT ${lutId}`, lutId)
}

export function touchLut(lutId: number): void {
  getDb().prepare('UPDATE lut SET last_used_at = ? WHERE id = ?').run(Date.now(), lutId)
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
  cache.delete(lutId)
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
