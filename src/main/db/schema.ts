export const SCHEMA_VERSION = 3

export const SCHEMA_SQL = /* sql */ `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS root (
  id        INTEGER PRIMARY KEY,
  path      TEXT NOT NULL UNIQUE,
  kind      TEXT NOT NULL CHECK (kind IN ('photo','lut')),
  added_at  INTEGER NOT NULL,
  last_scan INTEGER
);

CREATE TABLE IF NOT EXISTS dir (
  id       INTEGER PRIMARY KEY,
  root_id  INTEGER NOT NULL REFERENCES root(id) ON DELETE CASCADE,
  path     TEXT NOT NULL UNIQUE,
  parent   TEXT,
  name     TEXT NOT NULL,
  mtime    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dir_parent ON dir(parent);
CREATE INDEX IF NOT EXISTS idx_dir_root   ON dir(root_id);

CREATE TABLE IF NOT EXISTS lut (
  id           INTEGER PRIMARY KEY,
  root_id      INTEGER NOT NULL REFERENCES root(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  file_name    TEXT NOT NULL,
  path         TEXT NOT NULL UNIQUE,
  dir_name     TEXT NOT NULL DEFAULT '',
  format       TEXT NOT NULL CHECK (format IN ('cube','3dl')),
  size_n       INTEGER NOT NULL,
  domain_min   TEXT NOT NULL,
  domain_max   TEXT NOT NULL,
  hash         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid','missing','invalid')),
  error        TEXT,
  warnings     TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  mtime        INTEGER,
  size         INTEGER,
  rating       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lut_root   ON lut(root_id);
CREATE INDEX IF NOT EXISTS idx_lut_status ON lut(status);
CREATE INDEX IF NOT EXISTS idx_lut_hash   ON lut(hash);
CREATE INDEX IF NOT EXISTS idx_lut_name   ON lut(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_lut_sort   ON lut(sort_order);
CREATE INDEX IF NOT EXISTS idx_lut_created ON lut(created_at);
CREATE INDEX IF NOT EXISTS idx_lut_last_used ON lut(last_used_at);
CREATE INDEX IF NOT EXISTS idx_lut_rating ON lut(rating);

CREATE TABLE IF NOT EXISTS tag (
  id   INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS lut_tag (
  lut_id INTEGER NOT NULL REFERENCES lut(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
  PRIMARY KEY (lut_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_lut_tag_tag ON lut_tag(tag_id);

CREATE TABLE IF NOT EXISTS photo (
  id         INTEGER PRIMARY KEY,
  root_id    INTEGER NOT NULL REFERENCES root(id) ON DELETE CASCADE,
  path       TEXT NOT NULL UNIQUE,
  dir_path   TEXT NOT NULL,
  name       TEXT NOT NULL,
  ext        TEXT NOT NULL,
  mtime      INTEGER NOT NULL,
  size       INTEGER NOT NULL,
  width      INTEGER,
  height     INTEGER,
  exif       TEXT,
  status     TEXT NOT NULL DEFAULT 'ok',
  indexed_at INTEGER NOT NULL,
  rating     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_photo_dir  ON photo(dir_path);
CREATE INDEX IF NOT EXISTS idx_photo_root ON photo(root_id);
CREATE INDEX IF NOT EXISTS idx_photo_dir_name ON photo(dir_path, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_photo_dir_rating ON photo(dir_path, rating);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

/**
 * v1 → v2：LUT 增加 mtime / size，用于扫描时跳过未变化的文件；
 * 同时补齐排序与复合查询所需的索引。
 */
export const MIGRATION_V2_SQL = /* sql */ `
ALTER TABLE lut ADD COLUMN mtime INTEGER;
ALTER TABLE lut ADD COLUMN size INTEGER;
CREATE INDEX IF NOT EXISTS idx_lut_name   ON lut(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_lut_sort   ON lut(sort_order);
CREATE INDEX IF NOT EXISTS idx_lut_created ON lut(created_at);
CREATE INDEX IF NOT EXISTS idx_lut_last_used ON lut(last_used_at);
CREATE INDEX IF NOT EXISTS idx_photo_dir_name ON photo(dir_path, name COLLATE NOCASE);
`

/** v2 → v3：LUT / 照片各自独立的 0–5 星评分 */
export const MIGRATION_V3_SQL = /* sql */ `
ALTER TABLE lut ADD COLUMN rating INTEGER NOT NULL DEFAULT 0;
ALTER TABLE photo ADD COLUMN rating INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_lut_rating ON lut(rating);
CREATE INDEX IF NOT EXISTS idx_photo_dir_rating ON photo(dir_path, rating);
`
