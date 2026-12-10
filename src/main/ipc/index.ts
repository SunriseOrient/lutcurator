import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { promises as fs } from 'node:fs'
import { basename, dirname, join, normalize } from 'node:path'
import { IPC } from '@shared/ipc'
import { APP_AUTHOR, APP_HOMEPAGE, APP_NAME, APP_RELEASES_URL } from '@shared/app-info'
import type {
  AppInfo,
  AppSettings,
  DirNode,
  ErrorCode,
  IpcResult,
  LutData,
  LutMeta,
  LutSort,
  PhotoMeta,
  PhotoSort,
  RootInfo,
  Tag,
  ExportRequest
} from '@shared/types'
import { getDb, readSetting, writeSetting } from '../db'
import {
  scanRoot,
  syncDirectories,
  dirChildren
} from '../services/scanner'
import {
  listLuts,
  getLutData,
  renameLut,
  setLutTags,
  touchLut,
  setLutRating
} from '../services/lutService'
import {
  listPhotos,
  decodePreview,
  readPreviewWebp,
  readImageSize,
  setPhotoRating
} from '../services/photoService'
import { applyLutRgba8, toSampler } from '../services/lutApply'
import { runExport } from '../services/exportService'
import { logPath, writeLog } from '../services/log'
import {
  createTask,
  completeTask,
  cancelTask,
  reportProgress,
  setTaskEmitter
} from '../services/taskCenter'

function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

function err(code: ErrorCode, message: string): IpcResult<never> {
  return { ok: false, code, message }
}

function mapErr(e: unknown): IpcResult<never> {
  const message = e instanceof Error ? e.message : String(e)
  if (e instanceof Error && 'code' in e) {
    const sysCode = (e as NodeJS.ErrnoException).code
    if (sysCode === 'ENOENT') return err('E_DIR_NOT_FOUND', message)
    if (sysCode === 'EACCES' || sysCode === 'EPERM') return err('E_DIR_PERMISSION', message)
    if (sysCode === 'ETIMEDOUT' || sysCode === 'ENETUNREACH' || sysCode === 'EHOSTDOWN')
      return err('E_DIR_UNREACHABLE', message)
    if (sysCode === 'ENOSPC') return err('E_EXPORT_DISK', message)
  }
  return err('E_INTERNAL', message)
}

async function statKind(p: string): Promise<'dir' | 'file' | 'missing'> {
  try {
    const st = await fs.stat(p)
    return st.isDirectory() ? 'dir' : 'file'
  } catch {
    return 'missing'
  }
}

export function registerIpc(win: BrowserWindow): void {
  setTaskEmitter((channel, payload) => {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  })

  /* ---------------- 根目录 ---------------- */

  ipcMain.handle(IPC.dirPick, async (_e, payload: { kind: 'photo' | 'lut' }) => {
    try {
      const res = await dialog.showOpenDialog(win, {
        title: payload.kind === 'photo' ? '选择照片目录' : '选择 LUT 目录',
        properties: ['openDirectory', 'multiSelections', 'dontAddToRecent']
      })
      if (res.canceled) return ok<string[]>([])
      return ok(res.filePaths)
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(
    IPC.dirAdd,
    async (_e, payload: { paths: string[]; kind: 'photo' | 'lut' }) => {
      try {
        const db = getDb()
        const added: RootInfo[] = []
        for (const raw of payload.paths) {
          let p = raw.trim()
          if (!p) continue
          // 用户可能直接选了文件：取其所在目录
          if ((await statKind(p)) === 'file') p = dirname(p)
          p = normalize(p)
          const existing = db.prepare('SELECT * FROM root WHERE path = ?').get(p) as
            | { id: number; path: string; kind: 'photo' | 'lut'; added_at: number; last_scan: number | null }
            | undefined
          if (existing) {
            if (existing.kind !== payload.kind) {
              db.prepare('UPDATE root SET kind = ? WHERE id = ?').run(payload.kind, existing.id)
            }
            added.push({
              id: existing.id,
              path: existing.path,
              kind: payload.kind,
              addedAt: existing.added_at,
              lastScan: existing.last_scan
            })
            continue
          }
          const info = db
            .prepare('INSERT INTO root (path, kind, added_at) VALUES (?,?,?)')
            .run(p, payload.kind, Date.now())
          const id = Number(info.lastInsertRowid)
          if (payload.kind === 'photo') await syncDirectories(id, p)
          added.push({ id, path: p, kind: payload.kind, addedAt: Date.now(), lastScan: null })
        }
        return ok(added)
      } catch (e) {
        return mapErr(e)
      }
    }
  )

  ipcMain.handle(IPC.dirList, () => {
    try {
      const rows = getDb().prepare('SELECT * FROM root ORDER BY added_at ASC').all() as Array<{
        id: number
        path: string
        kind: 'photo' | 'lut'
        added_at: number
        last_scan: number | null
      }>
      const roots: RootInfo[] = rows.map((r) => ({
        id: r.id,
        path: r.path,
        kind: r.kind,
        addedAt: r.added_at,
        lastScan: r.last_scan
      }))
      return ok(roots)
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.dirRemove, (_e, payload: { rootId: number }) => {
    try {
      getDb().prepare('DELETE FROM root WHERE id = ?').run(payload.rootId)
      return ok(true)
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.dirScan, async (_e, payload: { rootIds: number[] }) => {
    try {
      const task = createTask('scan')
      void (async () => {
        let failed = 0
        let message: string | undefined
        try {
          for (const id of payload.rootIds) {
            await scanRoot(task, id, (ch, data) => {
              if (!win.isDestroyed()) win.webContents.send(ch, data)
            })
          }
        } catch (e) {
          failed = 1
          message = e instanceof Error ? e.message : String(e)
        } finally {
          completeTask(task, failed, message)
        }
      })()
      return ok({ taskId: task.id })
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.dirChildren, (_e, payload: { dirPath: string }) => {
    try {
      const { dirs, photos } = dirChildren(payload.dirPath)
      const nodes: DirNode[] = dirs
      return ok({ dirs: nodes, photos })
    } catch (e) {
      return mapErr(e)
    }
  })

  /* ---------------- LUT ---------------- */

  ipcMain.handle(
    IPC.lutList,
    (_e, payload: { rootId?: number; tagIds?: number[]; sort?: LutSort }) => {
      try {
        return ok<LutMeta[]>(listLuts(payload ?? {}))
      } catch (e) {
        return mapErr(e)
      }
    }
  )

  ipcMain.handle(IPC.lutData, async (_e, payload: { lutId: number }) => {
    try {
      return ok<LutData>(await getLutData(payload.lutId))
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.lutRename, (_e, payload: { lutId: number; name: string }) => {
    try {
      renameLut(payload.lutId, payload.name)
      return ok(true)
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.lutSetTags, (_e, payload: { lutId: number; tagIds: number[] }) => {
    try {
      setLutTags(payload.lutId, payload.tagIds)
      return ok(true)
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.lutTouch, (_e, payload: { lutId: number }) => {
    try {
      touchLut(payload.lutId)
      return ok(true)
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.lutSetRating, (_e, payload: { lutId: number; rating: number }) => {
    try {
      setLutRating(payload.lutId, payload.rating)
      return ok(true)
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.lutReorder, (_e, payload: { orderedIds: number[] }) => {
    try {
      const db = getDb()
      const upd = db.prepare('UPDATE lut SET sort_order = ? WHERE id = ?')
      const tx = db.transaction(() => {
        payload.orderedIds.forEach((id, i) => upd.run(i + 1, id))
      })
      tx()
      return ok(true)
    } catch (e) {
      return mapErr(e)
    }
  })

  /* ---------------- 照片 ---------------- */

  ipcMain.handle(
    IPC.photoList,
    (_e, payload: { dirPath?: string; recursive?: boolean; sort?: PhotoSort }) => {
      try {
        return ok<PhotoMeta[]>(listPhotos(payload ?? {}))
      } catch (e) {
        return mapErr(e)
      }
    }
  )

  ipcMain.handle(IPC.photoSetRating, (_e, payload: { photoIds: number[]; rating: number }) => {
    try {
      setPhotoRating(payload.photoIds ?? [], payload.rating)
      return ok(true)
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(
    IPC.photoPreview,
    async (
      _e,
      payload: { photoId: number; maxSize: number; format?: 'webp' | 'raw' }
    ) => {
      try {
        const row = getDb()
          .prepare('SELECT path, mtime, size FROM photo WHERE id = ?')
          .get(payload.photoId) as
          | { path: string; mtime: number; size: number }
          | undefined
        if (!row) return err('E_PHOTO_DECODE', '照片不存在')
        const version = { mtime: row.mtime, size: row.size }

        // 网格缩略图直接回编码后的无损 WebP：主进程不再解码，IPC 只传几十 KB~2MB
        if (payload.format === 'webp' && payload.maxSize <= 1024) {
          const buf = await readPreviewWebp(row.path, payload.maxSize, version)
          const data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
          return ok({ width: 0, height: 0, format: 'webp' as const, data })
        }

        const preview = await decodePreview(row.path, payload.maxSize, version)
        // 复制为独立 ArrayBuffer 以安全跨进程传输
        const buf = preview.data.buffer.slice(
          preview.data.byteOffset,
          preview.data.byteOffset + preview.data.byteLength
        )
        return ok({
          width: preview.width,
          height: preview.height,
          format: 'raw' as const,
          data: buf
        })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        // 缩略图失败往往是网络盘抖动或个别文件损坏，记下来便于用户回看
        writeLog(
          'preview',
          'error',
          `photo=${payload.photoId} size=${payload.maxSize} format=${payload.format ?? 'raw'} ${msg}`
        )
        return err('E_PHOTO_DECODE', msg)
      }
    }
  )

  /* ---------------- 渲染进程日志 ---------------- */

  ipcMain.handle(
    IPC.appLog,
    (_e, payload: { scope: string; level: 'info' | 'warn' | 'error'; message: string }) => {
      writeLog(payload.scope || 'renderer', payload.level || 'error', payload.message)
      return ok(true)
    }
  )

  ipcMain.handle(IPC.appLogPath, () => ok(logPath()))

  /* ---------------- 标签 ---------------- */

  ipcMain.handle(IPC.tagList, () => {
    try {
      const rows = getDb().prepare('SELECT * FROM tag ORDER BY name COLLATE NOCASE').all() as Tag[]
      return ok(rows)
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.tagUpsert, (_e, payload: { id?: number; name: string }) => {
    try {
      const db = getDb()
      const name = payload.name.trim()
      if (!name) return err('E_INVALID_ARG', '标签名不能为空')
      if (payload.id != null) {
        db.prepare('UPDATE tag SET name = ? WHERE id = ?').run(name, payload.id)
        return ok<Tag>({ id: payload.id, name })
      }
      const existing = db.prepare('SELECT * FROM tag WHERE name = ?').get(name) as Tag | undefined
      if (existing) return ok(existing)
      const info = db.prepare('INSERT INTO tag (name) VALUES (?)').run(name)
      return ok<Tag>({ id: Number(info.lastInsertRowid), name })
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.tagCreate, (_e, payload: { name: string }) => {
    try {
      const db = getDb()
      const base = payload.name.trim() || '新标签'
      // 名称冲突时追加序号，保证每次都真正新建
      let finalName = base
      let i = 2
      while (db.prepare('SELECT 1 FROM tag WHERE name = ?').get(finalName)) {
        finalName = `${base} ${i++}`
      }
      const info = db.prepare('INSERT INTO tag (name) VALUES (?)').run(finalName)
      return ok<Tag>({ id: Number(info.lastInsertRowid), name: finalName })
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.tagRemove, (_e, payload: { id: number }) => {
    try {
      getDb().prepare('DELETE FROM tag WHERE id = ?').run(payload.id)
      return ok(true)
    } catch (e) {
      return mapErr(e)
    }
  })

  /* ---------------- 导出 ---------------- */

  ipcMain.handle(IPC.exportRun, async (_e, req: ExportRequest) => {
    try {
      const task = createTask('export')
      void (async () => {
        let failed = 0
        let message: string | undefined
        try {
          const outcome = await runExport(task, req)
          failed = outcome.failed
          if (outcome.errors.length) message = outcome.errors.join('\n')
          if (outcome.skipped > 0) {
            message = [message, `跳过 ${outcome.skipped} 个同名文件`].filter(Boolean).join('\n')
          }
          console.log('[export] 完成', outcome.done, '失败', outcome.failed, '跳过', outcome.skipped)
          if (outcome.errors.length) console.error('[export] 明细\n' + outcome.errors.join('\n'))
        } catch (e) {
          failed = 1
          message = e instanceof Error ? e.message : String(e)
          console.error('[export] 异常', e)
        } finally {
          completeTask(task, failed, message)
        }
      })()
      return ok({ taskId: task.id })
    } catch (e) {
      return mapErr(e)
    }
  })

  ipcMain.handle(IPC.exportCancel, (_e, payload: { taskId: number }) => {
    return ok(cancelTask(payload.taskId))
  })

  ipcMain.handle(IPC.exportPickDir, async () => {
    try {
      const res = await dialog.showOpenDialog(win, {
        title: '选择导出目录',
        properties: ['openDirectory', 'createDirectory', 'dontAddToRecent']
      })
      if (res.canceled || res.filePaths.length === 0) return ok<string | null>(null)
      return ok<string | null>(res.filePaths[0])
    } catch (e) {
      return mapErr(e)
    }
  })

  /* ---------------- 设置 ---------------- */

  const DEFAULT_SETTINGS: AppSettings = {
    theme: 'dark',
    thumbDensity: 'medium',
    previewQuality: 'balanced',
    intensity: 1,
    sidebarWidth: 244,
    treePaneRatio: 0.45,
    tagPaneHeight: 190,
    exportDefaults: {
      format: 'jpeg',
      quality: 90,
      nameTemplate: '{原名}_{lut}_{n}',
      overwrite: 'skip',
      keepExif: true,
      keepIcc: false
    }
  }

  ipcMain.handle(IPC.settingsGet, () => {
    try {
      return ok<AppSettings>(readSetting('app', DEFAULT_SETTINGS))
    } catch (e) {
      return mapErr(e)
    }
  })

  /* ---------------- 窗口标题栏 ---------------- */

  ipcMain.handle(
    IPC.windowSetOverlay,
    (_e, payload: { color: string; symbolColor: string }) => {
      try {
        win.setTitleBarOverlay({
          color: payload.color,
          symbolColor: payload.symbolColor,
          height: 42
        })
        return ok(true)
      } catch (e) {
        return mapErr(e)
      }
    }
  )

  /* ---------------- 关于 ---------------- */

  ipcMain.handle(IPC.appInfo, async () => {
    // 版本与作者以 package.json 为准（打包后 package.json 在 asar 内同样可读）
    let version = app.getVersion()
    let author = APP_AUTHOR
    try {
      const raw = await fs.readFile(join(app.getAppPath(), 'package.json'), 'utf8')
      const pkg = JSON.parse(raw) as {
        version?: string
        author?: string | { name?: string }
      }
      if (pkg.version) version = pkg.version
      const name = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name
      if (name) author = name
    } catch (e) {
      console.warn('[app] 读取 package.json 失败，使用默认元信息', e)
    }
    const info: AppInfo = {
      name: APP_NAME,
      version,
      author,
      homepage: APP_HOMEPAGE,
      releasesUrl: APP_RELEASES_URL
    }
    return ok(info)
  })

  ipcMain.handle(IPC.shellOpenExternal, async (_e, payload: { url: string }) => {
    try {
      const url = new URL(payload.url)
      // 只放行 GitHub 的 https 链接，避免渲染进程被注入后打开任意协议
      if (url.protocol !== 'https:' || url.hostname !== 'github.com') {
        return err('E_INVALID_ARG', `不支持的链接：${payload.url}`)
      }
      await shell.openExternal(url.toString())
      return ok(true)
    } catch (e) {
      return mapErr(e)
    }
  })

  /* ---------------- 调试：CPU 路径（用于 parity 自检） ---------------- */

  ipcMain.handle(
    IPC.debugApplyLut,
    async (
      _e,
      payload: { photoId: number; lutId: number; maxSize: number; intensity: number }
    ) => {
      try {
        const row = getDb()
          .prepare('SELECT path, mtime, size FROM photo WHERE id = ?')
          .get(payload.photoId) as
          | { path: string; mtime: number; size: number }
          | undefined
        if (!row) return err('E_PHOTO_DECODE', '照片不存在')

        const preview = await decodePreview(row.path, payload.maxSize, {
          mtime: row.mtime,
          size: row.size
        })
        const lutData = await getLutData(payload.lutId)
        const sampler = toSampler(lutData)
        const out = applyLutRgba8(
          new Uint8Array(preview.data),
          preview.width,
          preview.height,
          sampler,
          payload.intensity
        )
        const buf = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength)
        return ok({ width: preview.width, height: preview.height, data: buf })
      } catch (e) {
        return mapErr(e)
      }
    }
  )

  ipcMain.handle(IPC.settingsSet, (_e, payload: { patch: Partial<AppSettings> }) => {
    try {
      const current = readSetting('app', DEFAULT_SETTINGS)
      const next: AppSettings = { ...current, ...payload.patch }
      writeSetting('app', next)
      return ok(next)
    } catch (e) {
      return mapErr(e)
    }
  })
}

export { reportProgress, readImageSize }
