import Database from 'better-sqlite3'
import { app } from 'electron'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema'

let db: Database.Database | null = null

export function getDb(): Database.Database {
  if (db) return db
  const dir = app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'lutelier.db')
  db = new Database(file)
  db.pragma('journal_mode = WAL')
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
    conn.exec(SCHEMA_SQL)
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
