import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '@shared/ipc'
import type {
  AppInfo,
  AppSettings,
  DirNode,
  ExportRequest,
  IndexUpdated,
  IpcResult,
  LutData,
  LutMeta,
  LutSort,
  PhotoMeta,
  PhotoSort,
  RootInfo,
  Tag,
  TaskProgress,
  TaskResult
} from '@shared/types'

const api = {
  dir: {
    pick: (kind: 'photo' | 'lut'): Promise<IpcResult<string[]>> =>
      ipcRenderer.invoke(IPC.dirPick, { kind }),
    add: (paths: string[], kind: 'photo' | 'lut'): Promise<IpcResult<RootInfo[]>> =>
      ipcRenderer.invoke(IPC.dirAdd, { paths, kind }),
    list: (): Promise<IpcResult<RootInfo[]>> => ipcRenderer.invoke(IPC.dirList),
    remove: (rootId: number): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.dirRemove, { rootId }),
    scan: (rootIds: number[]): Promise<IpcResult<{ taskId: number }>> =>
      ipcRenderer.invoke(IPC.dirScan, { rootIds }),
    children: (dirPath: string): Promise<
      IpcResult<{
        dirs: DirNode[]
        photos: Array<{ id: number; name: string; path: string }>
        photoTotal: number
      }>
    > => ipcRenderer.invoke(IPC.dirChildren, { dirPath })
  },
  lut: {
    list: (opts: { rootId?: number; tagIds?: number[]; sort?: LutSort }): Promise<IpcResult<LutMeta[]>> =>
      ipcRenderer.invoke(IPC.lutList, opts),
    data: (lutId: number): Promise<IpcResult<LutData>> =>
      ipcRenderer.invoke(IPC.lutData, { lutId }),
    rename: (lutId: number, name: string): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.lutRename, { lutId, name }),
    setTags: (lutId: number, tagIds: number[]): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.lutSetTags, { lutId, tagIds }),
    touch: (lutId: number): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.lutTouch, { lutId }),
    reorder: (orderedIds: number[]): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.lutReorder, { orderedIds }),
    setRating: (lutId: number, rating: number): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.lutSetRating, { lutId, rating })
  },
  photo: {
    list: (opts: {
      dirPath?: string
      recursive?: boolean
      sort?: PhotoSort
      lite?: boolean
    }): Promise<IpcResult<PhotoMeta[]>> => ipcRenderer.invoke(IPC.photoList, opts),
    preview: (
      photoId: number,
      maxSize: number,
      format: 'webp' | 'raw' = 'raw'
    ): Promise<
      IpcResult<{ width: number; height: number; format: 'webp' | 'raw'; data: ArrayBuffer }>
    > => ipcRenderer.invoke(IPC.photoPreview, { photoId, maxSize, format }),
    setRating: (photoIds: number[], rating: number): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.photoSetRating, { photoIds, rating })
  },
  tag: {
    list: (): Promise<IpcResult<Tag[]>> => ipcRenderer.invoke(IPC.tagList),
    upsert: (name: string, id?: number): Promise<IpcResult<Tag>> =>
      ipcRenderer.invoke(IPC.tagUpsert, { name, id }),
    create: (name: string): Promise<IpcResult<Tag>> =>
      ipcRenderer.invoke(IPC.tagCreate, { name }),
    remove: (id: number): Promise<IpcResult<boolean>> => ipcRenderer.invoke(IPC.tagRemove, { id })
  },
  exporter: {
    run: (req: ExportRequest): Promise<IpcResult<{ taskId: number }>> =>
      ipcRenderer.invoke(IPC.exportRun, req),
    cancel: (taskId: number): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.exportCancel, { taskId }),
    pickDir: (): Promise<IpcResult<string | null>> => ipcRenderer.invoke(IPC.exportPickDir)
  },
  windowCtl: {
    setOverlay: (color: string, symbolColor: string): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.windowSetOverlay, { color, symbolColor })
  },
  debug: {
    applyLut: (p: {
      photoId: number
      lutId: number
      maxSize: number
      intensity: number
    }): Promise<IpcResult<{ width: number; height: number; data: ArrayBuffer }>> =>
      ipcRenderer.invoke(IPC.debugApplyLut, p)
  },
  settings: {
    get: (): Promise<IpcResult<AppSettings>> => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch: Partial<AppSettings>): Promise<IpcResult<AppSettings>> =>
      ipcRenderer.invoke(IPC.settingsSet, { patch })
  },
  app: {
    info: (): Promise<IpcResult<AppInfo>> => ipcRenderer.invoke(IPC.appInfo),
    /** 把渲染进程的异常写进主进程日志文件 */
    log: (
      scope: string,
      level: 'info' | 'warn' | 'error',
      message: string
    ): Promise<IpcResult<boolean>> => ipcRenderer.invoke(IPC.appLog, { scope, level, message }),
    logPath: (): Promise<IpcResult<string>> => ipcRenderer.invoke(IPC.appLogPath)
  },
  shell: {
    openExternal: (url: string): Promise<IpcResult<boolean>> =>
      ipcRenderer.invoke(IPC.shellOpenExternal, { url })
  },
  events: {
    onTaskProgress: (fn: (p: TaskProgress) => void): (() => void) => {
      const h = (_e: unknown, p: TaskProgress): void => fn(p)
      ipcRenderer.on(IPC.taskProgress, h)
      return () => ipcRenderer.removeListener(IPC.taskProgress, h)
    },
    onTaskDone: (fn: (p: TaskResult) => void): (() => void) => {
      const h = (_e: unknown, p: TaskResult): void => fn(p)
      ipcRenderer.on(IPC.taskDone, h)
      return () => ipcRenderer.removeListener(IPC.taskDone, h)
    },
    onIndexUpdated: (fn: (p: IndexUpdated) => void): (() => void) => {
      const h = (_e: unknown, p: IndexUpdated): void => fn(p)
      ipcRenderer.on(IPC.indexUpdated, h)
      return () => ipcRenderer.removeListener(IPC.indexUpdated, h)
    }
  }
}

export type LutelierApi = typeof api

contextBridge.exposeInMainWorld('lutelier', api)
