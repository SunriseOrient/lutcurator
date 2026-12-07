import { promises as fs, type Dirent, type Stats } from 'node:fs'
import { join, basename, dirname, normalize } from 'node:path'
import type { IndexUpdated } from '@shared/types'
import { getDb } from '../db'
import { IMAGE_EXTENSIONS, LUT_EXTENSIONS, UNSUPPORTED_HINTS } from './photoService'
import { readPhotoMeta } from './photoService'
import { ingestLutFile } from './lutService'
import { isCancelled, reportProgress, setTotal, type TaskLike } from './taskCenter'

type Task = TaskLike

/** 照片解析并发数：每张照片要 stat + 读尺寸 + 读 EXIF，串行时是首次索引的主要瓶颈 */
const PHOTO_CONCURRENCY = 8
/** 每批写入的行数：批量事务把逐行 fsync 合并成一次 */
const PHOTO_BATCH = 200
/** LUT 解析是同步的：批次不宜过大，避免大文件批量导入时长时间阻塞主进程 */
const LUT_BATCH = 32
const DIR_BATCH = 500
/** 每轮并发 readdir 的目录数 */
const READDIR_BATCH = 64

interface DirEntryCollected {
  path: string
  parent: string | null
  name: string
}

interface Collected {
  files: string[]
  dirs: DirEntryCollected[]
}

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

  // 统一为 OS 原生分隔符：种子/手工写入的根路径可能用 '/'，而 join() 产出
  // '\'，不一致会让 dir_path 精确匹配全部落空
  const rootPath = normalize(root.path)

  const stats: IndexUpdated = { rootId, added: 0, updated: 0, missing: 0, unsupported: 0 }
  const seenPaths = new Set<string>()

  // 单次遍历收集文件与目录：旧实现为了统计进度把整棵树走了三遍
  const { files, dirs } = await collectTree(rootPath)

  const isSupported = (p: string): boolean => {
    const ext = extOf(p)
    return root.kind === 'photo' ? IMAGE_EXTENSIONS.has(ext) : LUT_EXTENSIONS.has(ext)
  }
  for (const f of files) {
    if (root.kind === 'photo' && UNSUPPORTED_HINTS.has(extOf(f))) stats.unsupported++
  }

  const targets = files.filter(isSupported)
  setTotal(task, targets.length)
  reportProgress(task, '准备扫描…', true)

  if (root.kind === 'lut') {
    await scanLuts(task, rootId, rootPath, targets, seenPaths, stats)
  } else {
    await scanPhotos(task, rootId, targets, seenPaths, stats)
  }

  if (!isCancelled(task)) {
    // 未被本次扫描看到的条目 → 标记 missing（批量事务）
    const table = root.kind === 'photo' ? 'photo' : 'lut'
    const rows = db.prepare(`SELECT id, path FROM ${table} WHERE root_id = ?`).all(rootId) as Array<{
      id: number
      path: string
    }>
    const markMissing = db.prepare(`UPDATE ${table} SET status = 'missing' WHERE id = ?`)
    const missing = rows.filter((r) => !seenPaths.has(r.path))
    for (let i = 0; i < missing.length; i += DIR_BATCH) {
      const chunk = missing.slice(i, i + DIR_BATCH)
      db.transaction(() => {
        for (const r of chunk) markMissing.run(r.id)
      })()
    }
    stats.missing = missing.length
    db.prepare('UPDATE root SET last_scan = ? WHERE id = ?').run(Date.now(), rootId)
    // 照片根目录登记目录树，供左栏懒加载；复用本次遍历结果，不再重复走盘
    if (root.kind === 'photo') upsertDirs(rootId, dirs)
  }

  emit('index:updated', stats)
  return stats
}

/* ------------------------------------------------------------------ */
/* 照片                                                               */
/* ------------------------------------------------------------------ */

async function scanPhotos(
  task: Task,
  rootId: number,
  targets: string[],
  seenPaths: Set<string>,
  stats: IndexUpdated
): Promise<void> {
  const db = getDb()
  const getRow = db.prepare('SELECT id, mtime, size, status FROM photo WHERE path = ?')
  const updateRow = db.prepare(
    `UPDATE photo SET root_id=?, dir_path=?, name=?, ext=?, mtime=?, size=?, width=?, height=?,
      exif=?, status='ok', indexed_at=? WHERE id=?`
  )
  const insertRow = db.prepare(
    `INSERT INTO photo (root_id, path, dir_path, name, ext, mtime, size, width, height, exif,
      status, indexed_at) VALUES (?,?,?,?,?,?,?,?,?,?,'ok',?)`
  )

  const pending: Array<() => void> = []
  const flush = (): void => {
    if (pending.length === 0) return
    const ops = pending.slice()
    pending.length = 0
    db.transaction(() => {
      for (const op of ops) op()
    })()
  }

  const processOne = async (abs: string): Promise<void> => {
    let st: Stats
    try {
      st = await fs.stat(abs)
    } catch {
      return
    }

    const mtime = Math.round(st.mtimeMs)
    const size = st.size
    const existing = getRow.get(abs) as
      | { id: number; mtime: number; size: number; status: string }
      | undefined

    // 未变化且状态正常：跳过元数据解析（missing 的条目需要恢复）
    if (existing && existing.status === 'ok' && existing.mtime === mtime && existing.size === size) {
      return
    }

    const dirAbs = dirname(abs)
    const name = basename(abs)
    const ext = extOf(abs)
    const meta = await readPhotoMeta(abs)
    const exifJson = meta.exif ? JSON.stringify(meta.exif) : null
    const now = Date.now()
    const width = meta.width
    const height = meta.height

    if (existing) {
      pending.push(() =>
        updateRow.run(
          rootId,
          dirAbs,
          name,
          ext,
          mtime,
          size,
          width,
          height,
          exifJson,
          now,
          existing.id
        )
      )
      stats.updated++
    } else {
      pending.push(() =>
        insertRow.run(
          rootId,
          abs,
          dirAbs,
          name,
          ext,
          mtime,
          size,
          width,
          height,
          exifJson,
          now
        )
      )
      stats.added++
    }
    if (pending.length >= PHOTO_BATCH) flush()
  }

  await runPool(
    targets,
    PHOTO_CONCURRENCY,
    async (abs) => {
      if (isCancelled(task)) return
      seenPaths.add(abs)
      task.done++
      reportProgress(task, basename(abs))
      await processOne(abs)
    },
    () => isCancelled(task)
  )
  flush()
}

/* ------------------------------------------------------------------ */
/* LUT                                                                */
/* ------------------------------------------------------------------ */

async function scanLuts(
  task: Task,
  rootId: number,
  rootPath: string,
  targets: string[],
  seenPaths: Set<string>,
  stats: IndexUpdated
): Promise<void> {
  const db = getDb()
  // ingestLutFile 是同步实现：按批放进事务，省掉逐条提交的 fsync
  for (let i = 0; i < targets.length; i += LUT_BATCH) {
    if (isCancelled(task)) break
    const chunk = targets.slice(i, i + LUT_BATCH)
    db.transaction(() => {
      for (const abs of chunk) {
        if (isCancelled(task)) return
        seenPaths.add(abs)
        task.done++
        reportProgress(task, basename(abs))
        const res = ingestLutFile(rootId, rootPath, abs)
        if (res.action === 'added') stats.added++
        else if (res.action === 'updated') stats.updated++
        else if (res.action === 'invalid') stats.updated++
      }
    })()
  }
}

/* ------------------------------------------------------------------ */
/* 目录树                                                             */
/* ------------------------------------------------------------------ */

interface CollectOptions {
  /** 只关心目录（新增照片根目录时不需要文件列表） */
  dirsOnly?: boolean
}

async function collectTree(rootPath: string, opts: CollectOptions = {}): Promise<Collected> {
  const files: string[] = []
  const dirs: DirEntryCollected[] = [{ path: rootPath, parent: null, name: basename(rootPath) }]

  let frontier = [rootPath]
  while (frontier.length > 0) {
    const next: string[] = []
    for (let i = 0; i < frontier.length; i += READDIR_BATCH) {
      const batch = frontier.slice(i, i + READDIR_BATCH)
      // 同一层的目录并发列目录，避免深树串行往返
      const listings = await Promise.all(
        batch.map(async (dir): Promise<Dirent[]> => {
          try {
            return await fs.readdir(dir, { withFileTypes: true })
          } catch {
            return [] // 权限不足或不可达：跳过该子目录，不中断整体扫描
          }
        })
      )
      for (let j = 0; j < batch.length; j++) {
        const dir = batch[j]
        for (const entry of listings[j]) {
          const abs = join(dir, entry.name)
          if (entry.isDirectory()) {
            if (entry.name.startsWith('.')) continue
            dirs.push({ path: abs, parent: dir, name: entry.name })
            next.push(abs)
          } else if (entry.isFile() && !opts.dirsOnly) {
            files.push(abs)
          }
        }
      }
    }
    frontier = next
  }

  return { files, dirs }
}

function upsertDirs(rootId: number, dirs: DirEntryCollected[]): void {
  if (dirs.length === 0) return
  const db = getDb()
  const insert = db.prepare(
    'INSERT INTO dir (root_id, path, parent, name) VALUES (?,?,?,?) ON CONFLICT(path) DO NOTHING'
  )
  for (let i = 0; i < dirs.length; i += DIR_BATCH) {
    const chunk = dirs.slice(i, i + DIR_BATCH)
    db.transaction(() => {
      for (const d of chunk) insert.run(rootId, d.path, d.parent, d.name)
    })()
  }
}

/** 把目录登记到 dir 表，供左栏懒加载（新增根目录时调用） */
export async function syncDirectories(rootId: number, rootPath: string): Promise<void> {
  const { dirs } = await collectTree(normalize(rootPath), { dirsOnly: true })
  upsertDirs(rootId, dirs)
}

/** 左栏目录树只展示每个目录的前若干张照片，扁平大目录不会一次性渲染上万行 */
const TREE_PHOTO_LIMIT = 400

export function dirChildren(rawDirPath: string): {
  dirs: Array<{ path: string; name: string; photoCount: number; hasChildren: boolean }>
  photos: Array<{ id: number; name: string; path: string }>
  photoTotal: number
} {
  const db = getDb()
  const dirPath = normalize(rawDirPath)
  // 单条语句取回全部子目录：关联子查询各走一次索引（idx_photo_dir /
  // idx_dir_parent），不会像全表 GROUP BY 那样随照片总量线性变差
  const dirs = (
    db
      .prepare(
        `SELECT d.path, d.name,
                (SELECT COUNT(*) FROM photo p WHERE p.dir_path = d.path) AS photoCount,
                EXISTS(SELECT 1 FROM dir x WHERE x.parent = d.path) AS hasChildren
         FROM dir d
         WHERE d.parent = ?
         ORDER BY d.name COLLATE NOCASE`
      )
      .all(dirPath) as Array<{
      path: string
      name: string
      photoCount: number
      hasChildren: number
    }>
  ).map((d) => ({
    path: d.path,
    name: d.name,
    photoCount: d.photoCount,
    hasChildren: d.hasChildren === 1
  }))

  const photoTotal = (
    db.prepare('SELECT COUNT(*) AS c FROM photo WHERE dir_path = ?').get(dirPath) as { c: number }
  ).c
  const photos = db
    .prepare(
      'SELECT id, name, path FROM photo WHERE dir_path = ? ORDER BY name COLLATE NOCASE LIMIT ?'
    )
    .all(dirPath, TREE_PHOTO_LIMIT) as Array<{ id: number; name: string; path: string }>

  return { dirs, photos, photoTotal }
}

/* ------------------------------------------------------------------ */
/* 工具                                                               */
/* ------------------------------------------------------------------ */

async function runPool<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
  cancelled: () => boolean
): Promise<void> {
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!cancelled()) {
      const i = index++
      if (i >= items.length) return
      await fn(items[i])
    }
  })
  await Promise.all(workers)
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
