import { promises as fs, type Dirent } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import type { IndexUpdated } from '@shared/types'
import { getDb } from '../db'
import { IMAGE_EXTENSIONS, LUT_EXTENSIONS, UNSUPPORTED_HINTS } from './photoService'
import { readExif, readImageSize } from './photoService'
import { ingestLutFile } from './lutService'
import { isCancelled, reportProgress, setTotal, type TaskLike } from './taskCenter'

type Task = TaskLike

export async function scanRoot(
  task: Task,
  rootId: number,
  emit: (channel: string, payload: IndexUpdated) => void
): Promise<IndexUpdated> {
  const db = getDb()
  const root = db.prepare('SELECT * FROM root WHERE id = ?').get(rootId) as
    | { id: number; path: string; kind: 'photo' | 'lut' }
    | undefined
  if (!root) throw new Error(`根目录不存在：${rootId}`)

  const stats: IndexUpdated = { rootId, added: 0, updated: 0, missing: 0, unsupported: 0 }
  const seenPaths = new Set<string>()

  // 先统计待处理文件数，让进度条有准确分母
  let total = 0
  await walk(root.path, root.path, async (abs) => {
    const ext = extOf(abs)
    if (root.kind === 'photo' && IMAGE_EXTENSIONS.has(ext)) total++
    else if (root.kind === 'lut' && LUT_EXTENSIONS.has(ext)) total++
  })
  setTotal(task, total)
  reportProgress(task, '准备扫描…', true)

  await walk(root.path, root.path, async (abs, dirAbs) => {
    if (isCancelled(task)) return

    const ext = extOf(abs)
    const isPhoto = root.kind === 'photo' && IMAGE_EXTENSIONS.has(ext)
    const isLut = root.kind === 'lut' && LUT_EXTENSIONS.has(ext)

    if (!isPhoto && !isLut) {
      if (UNSUPPORTED_HINTS.has(ext)) stats.unsupported++
      return
    }

    seenPaths.add(abs)
    task.done++
    reportProgress(task, basename(abs))

    if (isLut) {
      const res = ingestLutFile(rootId, root.path, abs)
      if (res.action === 'added') stats.added++
      else if (res.action === 'updated') stats.updated++
      else if (res.action === 'invalid') stats.updated++
      return
    }

    await upsertPhoto(rootId, abs, dirAbs, stats)
  })

  if (!isCancelled(task)) {
    // 未被本次扫描看到的条目 → 标记 missing
    const table = root.kind === 'photo' ? 'photo' : 'lut'
    const rows = db.prepare(`SELECT id, path FROM ${table} WHERE root_id = ?`).all(rootId) as Array<{
      id: number
      path: string
    }>
    const markMissing = db.prepare(`UPDATE ${table} SET status = 'missing' WHERE id = ?`)
    for (const r of rows) {
      if (!seenPaths.has(r.path)) {
        markMissing.run(r.id)
        stats.missing++
      }
    }
    db.prepare('UPDATE root SET last_scan = ? WHERE id = ?').run(Date.now(), rootId)
    // 照片根目录需要登记目录树，供左栏懒加载
    if (root.kind === 'photo') await syncDirectories(rootId, root.path)
  }

  emit('index:updated', stats)
  return stats
}

async function upsertPhoto(
  rootId: number,
  absPath: string,
  dirPath: string,
  stats: IndexUpdated
): Promise<void> {
  const db = getDb()
  let st: Awaited<ReturnType<typeof fs.stat>>
  try {
    st = await fs.stat(absPath)
  } catch {
    return
  }

  const existing = db.prepare('SELECT id, mtime, size FROM photo WHERE path = ?').get(absPath) as
    | { id: number; mtime: number; size: number }
    | undefined

  const mtime = Math.round(st.mtimeMs)
  const size = st.size

  if (existing && existing.mtime === mtime && existing.size === size) return

  const name = basename(absPath)
  const ext = extOf(absPath)

  const [dim, exif] = await Promise.all([readImageSize(absPath), readExif(absPath)])
  const now = Date.now()

  if (existing) {
    db.prepare(
      `UPDATE photo SET root_id=?, dir_path=?, name=?, ext=?, mtime=?, size=?, width=?, height=?,
        exif=?, status='ok', indexed_at=? WHERE id=?`
    ).run(
      rootId,
      dirPath,
      name,
      ext,
      mtime,
      size,
      dim?.width ?? null,
      dim?.height ?? null,
      exif ? JSON.stringify(exif) : null,
      now,
      existing.id
    )
    stats.updated++
  } else {
    db.prepare(
      `INSERT INTO photo (root_id, path, dir_path, name, ext, mtime, size, width, height, exif,
        status, indexed_at) VALUES (?,?,?,?,?,?,?,?,?,?,'ok',?)`
    ).run(
      rootId,
      absPath,
      dirPath,
      name,
      ext,
      mtime,
      size,
      dim?.width ?? null,
      dim?.height ?? null,
      exif ? JSON.stringify(exif) : null,
      now
    )
    stats.added++
  }
}

/* ------------------------------------------------------------------ */
/* 目录树                                                             */
/* ------------------------------------------------------------------ */

async function walk(
  rootPath: string,
  dir: string,
  onFile: (abs: string, dirAbs: string) => Promise<void>
): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return // 权限不足或不可达：跳过该子目录，不中断整体扫描
  }

  for (const entry of entries) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.')) continue
      await walk(rootPath, abs, onFile)
    } else if (entry.isFile()) {
      await onFile(abs, dir)
    }
  }
}

/** 把目录登记到 dir 表，供左栏懒加载 */
export async function syncDirectories(rootId: number, rootPath: string): Promise<void> {
  const db = getDb()
  const insert = db.prepare(
    'INSERT INTO dir (root_id, path, parent, name) VALUES (?,?,?,?) ON CONFLICT(path) DO NOTHING'
  )
  const tx = db.transaction(() => {
    insert.run(rootId, rootPath, null, basename(rootPath))
  })
  tx()

  const stack: string[] = [rootPath]
  while (stack.length) {
    const dir = stack.pop()!
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const abs = join(dir, entry.name)
      db.prepare(
        'INSERT INTO dir (root_id, path, parent, name) VALUES (?,?,?,?) ON CONFLICT(path) DO NOTHING'
      ).run(rootId, abs, dir, entry.name)
      stack.push(abs)
    }
  }
}

export function dirChildren(dirPath: string): {
  dirs: Array<{ path: string; name: string; photoCount: number; hasChildren: boolean }>
  photos: Array<{ id: number; name: string; path: string }>
} {
  const db = getDb()
  const dirs = (
    db.prepare('SELECT path, name FROM dir WHERE parent = ? ORDER BY name COLLATE NOCASE').all(
      dirPath
    ) as Array<{ path: string; name: string }>
  ).map((d) => {
    const photoCount = (
      db.prepare('SELECT COUNT(*) AS c FROM photo WHERE dir_path = ?').get(d.path) as { c: number }
    ).c
    const hasChildren = !!db.prepare('SELECT 1 FROM dir WHERE parent = ? LIMIT 1').get(d.path)
    return { path: d.path, name: d.name, photoCount, hasChildren }
  })

  const photos = db
    .prepare('SELECT id, name, path FROM photo WHERE dir_path = ? ORDER BY name COLLATE NOCASE')
    .all(dirPath) as Array<{ id: number; name: string; path: string }>

  return { dirs, photos }
}

function extOf(p: string): string {
  const i = p.lastIndexOf('.')
  return i >= 0 ? p.slice(i + 1).toLowerCase() : ''
}

export function rootPathOf(rootId: number): string | null {
  const row = getDb().prepare('SELECT path FROM root WHERE id = ?').get(rootId) as
    | { path: string }
    | undefined
  return row?.path ?? null
}

export { dirname }
