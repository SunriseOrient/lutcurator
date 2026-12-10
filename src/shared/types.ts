/** 主进程 / 渲染进程共享类型。不得 import node: 或 vue。 */

/** 「关于」弹层所需的应用元信息 */
export interface AppInfo {
  name: string
  version: string
  author: string
  homepage: string
  releasesUrl: string
}

export type RootKind = 'photo' | 'lut'

export interface RootInfo {
  id: number
  path: string
  kind: RootKind
  addedAt: number
  lastScan: number | null
}

export type LutStatus = 'valid' | 'missing' | 'invalid'
export type LutFormat = 'cube' | '3dl'

export interface LutMeta {
  id: number
  rootId: number
  name: string
  fileName: string
  path: string
  dirName: string
  format: LutFormat
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  hash: string
  status: LutStatus
  error?: string
  tagIds: number[]
  createdAt: number
  lastUsedAt: number | null
  /** 0–5 星，0 表示未评分 */
  rating: number
}

export interface LutData {
  lutId: number
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  /** Float32，长度 size³×3，索引 (b*N+g)*N+r，红变化最快 */
  data: ArrayBuffer
}

export interface PhotoMeta {
  id: number
  rootId: number
  path: string
  dirPath: string
  name: string
  width: number
  height: number
  mtime: number
  size: number
  exif?: PhotoExif
  /** 0–5 星，0 表示未评分 */
  rating: number
}

export interface PhotoExif {
  camera?: string
  lens?: string
  takenAt?: string
}

export interface DirNode {
  path: string
  name: string
  photoCount: number
  hasChildren: boolean
}

export interface Tag {
  id: number
  name: string
}

export type TaskKind = 'scan' | 'thumbnail' | 'export'

export interface TaskProgress {
  taskId: number
  kind: TaskKind
  total: number
  done: number
  label: string
  cancellable: boolean
}

export interface TaskResult {
  taskId: number
  kind: TaskKind
  ok: boolean
  cancelled: boolean
  done: number
  failed: number
  message?: string
}

export interface IndexUpdated {
  rootId: number
  added: number
  updated: number
  missing: number
  unsupported: number
}

export type ExportRange = 'single' | 'byDir' | 'byFilter' | 'manual'
export type ExportFormat = 'jpeg' | 'png' | 'tiff'
export type OverwritePolicy = 'skip' | 'replace' | 'increment'

export interface ExportOptions {
  format: ExportFormat
  quality: number
  nameTemplate: string
  overwrite: OverwritePolicy
  keepExif: boolean
  keepIcc: boolean
  /** 0..1，必须与预览使用的强度一致 */
  intensity: number
}

export interface ExportRequest {
  lutId: number
  range: ExportRange
  photoIds?: number[]
  dirPath?: string
  outputDir: string
  options: ExportOptions
}

export type LutSort = 'name' | 'createdAt' | 'lastUsedAt' | 'custom' | 'rating'
export type PhotoSort = 'takenAt' | 'name' | 'addedAt' | 'rating'

export interface AppSettings {
  theme: 'dark' | 'light'
  thumbDensity: 'small' | 'medium' | 'large'
  /** 预览图质量：精细 / 均衡 / 节约，决定预览纹理的解码尺寸 */
  previewQuality: 'fine' | 'balanced' | 'eco'
  intensity: number
  /** 左栏宽度（px） */
  sidebarWidth: number
  /** 左栏内「照片目录 / LUT」两个分区的纵向分配比例（0.2–0.8） */
  treePaneRatio: number
  /** 左栏底部标签区高度（px），可拖动调整 */
  tagPaneHeight: number
  exportDefaults: Omit<ExportOptions, 'intensity'>
}

export type ErrorCode =
  | 'E_DIR_NOT_FOUND'
  | 'E_DIR_UNREACHABLE'
  | 'E_DIR_PERMISSION'
  | 'E_LUT_PARSE'
  | 'E_LUT_NEUTRALITY'
  | 'E_PHOTO_DECODE'
  | 'E_PHOTO_UNSUPPORTED'
  | 'E_EXPORT_WRITE'
  | 'E_EXPORT_DISK'
  | 'E_INVALID_ARG'
  | 'E_INTERNAL'

export type IpcResult<T> = { ok: true; data: T } | { ok: false; code: ErrorCode; message: string }
