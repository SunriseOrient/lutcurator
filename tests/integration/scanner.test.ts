import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'

// electron 在测试环境不可用：把它们重定向到临时目录，避免污染真实用户数据
const dataDir = mkdtempSync(join(tmpdir(), 'lutelier-scan-'))
process.env['LUT_TEST_DATA'] = dataDir

vi.mock('electron', () => ({
  app: {
    getPath: () => process.env['LUT_TEST_DATA'],
    getVersion: () => '0.0.0'
  }
}))

const { getDb, closeDb } = await import('../../src/main/db')
const { scanRoot, dirChildren } = await import('../../src/main/services/scanner')
const { listLuts } = await import('../../src/main/services/lutService')

import type { IndexUpdated, TaskKind } from '@shared/types'
import type { TaskLike } from '../../src/main/services/taskCenter'

// better-sqlite3 由 postinstall 按 Electron ABI 编译，普通 Node 下加载会失败；
// 这类环境跳过数据库相关用例（Electron 内运行时才会真正执行）。
let sqliteUsable = true
try {
  const { default: Database } = await import('better-sqlite3')
  new Database(':memory:').close()
} catch {
  sqliteUsable = false
}

function makeTask(kind: TaskKind = 'scan'): TaskLike {
  return {
    id: 1,
    kind,
    total: 0,
    done: 0,
    label: '',
    cancelled: false,
    controller: new AbortController()
  }
}

function scan(rootId: number): Promise<IndexUpdated> {
  return scanRoot(makeTask(), rootId, () => {})
}

async function writeJpeg(path: string, w = 32, h = 24): Promise<void> {
  await sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 80, b: 40 } } })
    .jpeg()
    .toFile(path)
}

const CUBE = `TITLE "Test"
LUT_3D_SIZE 2
0 0 0
1 0 0
0 1 0
1 1 0
0 0 1
1 0 1
0 1 1
1 1 1
`

let photoRoot = ''
let lutRoot = ''

// 即使整组用例被跳过，也清理临时目录
afterAll(() => {
  try {
    closeDb()
  } catch {
    // 未初始化时忽略
  }
  rmSync(dataDir, { recursive: true, force: true })
})

describe.skipIf(!sqliteUsable)('扫描器', () => {
  beforeAll(async () => {
    photoRoot = join(dataDir, 'photos')
    mkdirSync(join(photoRoot, 'sub'), { recursive: true })
    await writeJpeg(join(photoRoot, 'a.jpg'))
    await writeJpeg(join(photoRoot, 'sub', 'b.jpg'))
    await writeJpeg(join(photoRoot, 'sub', 'c.png'))

    lutRoot = join(dataDir, 'luts')
    mkdirSync(lutRoot, { recursive: true })
    writeFileSync(join(lutRoot, 'film.cube'), CUBE)

    const db = getDb()
    db.prepare('INSERT INTO root (path, kind, added_at) VALUES (?,?,?)').run(
      photoRoot,
      'photo',
      Date.now()
    )
    db.prepare('INSERT INTO root (path, kind, added_at) VALUES (?,?,?)').run(
      lutRoot,
      'lut',
      Date.now()
    )
  })

  afterAll(() => {
    closeDb()
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('新库包含 mtime / size / rating 列', () => {
    const db = getDb()
    const lutCols = (db.prepare('PRAGMA table_info(lut)').all() as Array<{ name: string }>).map(
      (c) => c.name
    )
    expect(lutCols).toContain('mtime')
    expect(lutCols).toContain('size')
    expect(lutCols).toContain('rating')
    const photoCols = (
      db.prepare('PRAGMA table_info(photo)').all() as Array<{ name: string }>
    ).map((c) => c.name)
    expect(photoCols).toContain('rating')
  })

  it('照片根目录一次扫描入库，并登记目录树', async () => {
    const rootId = (getDb().prepare('SELECT id FROM root WHERE path = ?').get(photoRoot) as { id: number }).id
    const stats = await scan(rootId)
    expect(stats.added).toBe(3)
    expect(stats.updated).toBe(0)

    const photos = getDb().prepare('SELECT * FROM photo ORDER BY name').all() as Array<{
      name: string
      width: number
      height: number
      dir_path: string
    }>
    expect(photos.map((p) => p.name)).toEqual(['a.jpg', 'b.jpg', 'c.png'])
    expect(photos[0].width).toBe(32)
    expect(photos[0].height).toBe(24)

    const rootChildren = dirChildren(photoRoot)
    expect(rootChildren.dirs.map((d) => d.name)).toEqual(['sub'])
    expect(rootChildren.dirs[0].photoCount).toBe(2)
    expect(rootChildren.photos.map((p) => p.name)).toEqual(['a.jpg'])
    expect(rootChildren.photoTotal).toBe(1)

    const subChildren = dirChildren(join(photoRoot, 'sub'))
    expect(subChildren.dirs).toEqual([])
    expect(subChildren.photos.map((p) => p.name)).toEqual(['b.jpg', 'c.png'])
    expect(subChildren.photoTotal).toBe(2)
  })

  it('二次扫描利用 mtime/size 跳过未变化文件', async () => {
    const rootId = (getDb().prepare('SELECT id FROM root WHERE path = ?').get(photoRoot) as { id: number }).id
    const stats = await scan(rootId)
    expect(stats.added).toBe(0)
    expect(stats.updated).toBe(0)
    expect(stats.missing).toBe(0)
  })

  it('文件被删除后标记 missing', async () => {
    const gone = join(photoRoot, 'a.jpg')
    rmSync(gone)
    const rootId = (getDb().prepare('SELECT id FROM root WHERE path = ?').get(photoRoot) as { id: number }).id
    const stats = await scan(rootId)
    expect(stats.missing).toBe(1)
    const row = getDb().prepare('SELECT status FROM photo WHERE path = ?').get(gone) as {
      status: string
    }
    expect(row.status).toBe('missing')
  })

  it('LUT 入库记录 mtime/size，二次扫描不重复解析', async () => {
    const rootId = (getDb().prepare('SELECT id FROM root WHERE path = ?').get(lutRoot) as { id: number }).id
    const first = await scan(rootId)
    expect(first.added).toBe(1)

    const row = getDb().prepare('SELECT * FROM lut WHERE path = ?').get(
      join(lutRoot, 'film.cube')
    ) as { mtime: number | null; size: number | null; status: string; size_n: number }
    expect(row.status).toBe('valid')
    expect(row.size_n).toBe(2)
    expect(typeof row.mtime).toBe('number')
    expect(row.size).toBe(CUBE.length)

    const second = await scan(rootId)
    expect(second.added).toBe(0)
    expect(second.updated).toBe(0)
  })

  it('评分在重新扫描后保留', async () => {
    const db = getDb()
    const lutId = (db.prepare('SELECT id FROM lut LIMIT 1').get() as { id: number }).id
    const photoId = (db.prepare('SELECT id FROM photo LIMIT 1').get() as { id: number }).id
    expect(
      (db.prepare('SELECT rating FROM lut WHERE id = ?').get(lutId) as { rating: number }).rating
    ).toBe(0)
    db.prepare('UPDATE lut SET rating = 4 WHERE id = ?').run(lutId)
    db.prepare('UPDATE photo SET rating = 3 WHERE id = ?').run(photoId)

    const lutRootId = (
      db.prepare('SELECT id FROM root WHERE path = ?').get(lutRoot) as { id: number }
    ).id
    const photoRootId = (
      db.prepare('SELECT id FROM root WHERE path = ?').get(photoRoot) as { id: number }
    ).id
    await scan(lutRootId)
    await scan(photoRootId)

    expect(
      (db.prepare('SELECT rating FROM lut WHERE id = ?').get(lutId) as { rating: number }).rating
    ).toBe(4)
    expect(
      (db.prepare('SELECT rating FROM photo WHERE id = ?').get(photoId) as { rating: number })
        .rating
    ).toBe(3)
  })

  it('listLuts 一次查询带回标签与评分', () => {
    const db = getDb()
    const lutId = (db.prepare('SELECT id FROM lut LIMIT 1').get() as { id: number }).id
    const tag = db.prepare('INSERT INTO tag (name) VALUES (?)').run('胶片')
    db.prepare('INSERT INTO lut_tag (lut_id, tag_id) VALUES (?,?)').run(
      lutId,
      Number(tag.lastInsertRowid)
    )

    const luts = listLuts({})
    const hit = luts.find((l) => l.id === lutId)
    expect(hit?.tagIds).toEqual([Number(tag.lastInsertRowid)])
    expect(typeof hit?.rating).toBe('number')
  })
})
