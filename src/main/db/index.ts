import Database from 'better-sqlite3'
import { app } from 'electron'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { MIGRATION_V2_SQL, MIGRATION_V3_SQL, SCHEMA_SQL, SCHEMA_VERSION } from './schema'

let db: Database.Database | null = null

export function getDb(): Database.Database {
  if (db) return db
  const dir = app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'lutelier.db')
  db = new Database(file)
  db.pragma('journal_mode = WAL')
  // WAL 下 NORMAL 不会损坏数据库，只可能丢最后一次提交；相比 FULL 省掉每条提交的 fsync
  db.pragma('synchronous = NORMAL')
  // 32MB 页缓存：大库扫描 / 列表查询减少重复读页
  db.pragma('cache_size = -32768')
  db.pragma('foreign_keys = ON')
  migrate(db)
  return db
}

function migrate(conn: Database.Database): void {
  conn.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)`)
  const row = conn.prepare('SELECT MAX(version) AS v FROM schema_version').get() as {
    v: number | null
  }
  const current = row?.v ?? 0
  if (current >= SCHEMA_VERSION) return

  const tx = conn.transaction(() => {
    // 全新数据库：建表 SQL 已包含最新列与索引
    if (current < 1) conn.exec(SCHEMA_SQL)
    // 从 v1 升级：补列与索引（全新库跳过，避免重复 ALTER）
    if (current >= 1 && current < 2) conn.exec(MIGRATION_V2_SQL)
    // v2 → v3：评分列
    if (current >= 1 && current < 3) conn.exec(MIGRATION_V3_SQL)
    conn.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION)
  })
  tx()
}

export function closeDb(): void {
  if (db) {
    db.close()
    db = null
  }
}

/* ---------------- settings ---------------- */

export function readSetting<T>(key: string, fallback: T): T {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  if (!row) return fallback
  try {
    return JSON.parse(row.value) as T
  } catch {
    return fallback
  }
}

export function writeSetting(key: string, value: unknown): void {
  getDb()
    .prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    .run(key, JSON.stringify(value))
}
