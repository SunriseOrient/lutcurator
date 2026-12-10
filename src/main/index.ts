import { app, BrowserWindow, shell } from 'electron'
import { join, normalize } from 'node:path'
import { promises as fs } from 'node:fs'
import { registerIpc } from './ipc'
import { getDb, closeDb } from './db'
import { disposeLutPool } from './services/lutPool'
import { writeLog } from './services/log'

let mainWindow: BrowserWindow | null = null

/** 自动化冒烟模式：固定窗口尺寸并自动截图退出 */
function isSmoke(): boolean {
  return !!process.env['LUTELIER_SMOKE'] || !!process.env['LUTELIER_SMOKE_STEPS_FILE']
}

/**
 * 冒烟验证：设置 LUTELIER_SMOKE=<png 输出路径> 后，窗口加载完成并等待若干秒
 * 自动截图并退出。配合 LUTELIER_SEED_PHOTO / LUTELIER_SEED_LUT 预置根目录，
 * 可在无人值守环境下验证界面与索引流程。
 */
async function seedRoots(): Promise<void> {
  const db = getDb()
  const entries: Array<[string | undefined, 'photo' | 'lut']> = [
    [process.env['LUTELIER_SEED_PHOTO'], 'photo'],
    [process.env['LUTELIER_SEED_LUT'], 'lut']
  ]
  for (const [p, kind] of entries) {
    if (!p) continue
    const path = normalize(p)
    const exists = db.prepare('SELECT 1 FROM root WHERE path = ?').get(path)
    if (!exists) {
      db.prepare('INSERT INTO root (path, kind, added_at) VALUES (?,?,?)').run(
        path,
        kind,
        Date.now()
      )
    }
  }
}

interface SmokeStep {
  js?: string
  wait?: number
  out: string
}

async function runSmokeSteps(win: BrowserWindow, steps: SmokeStep[]): Promise<void> {
  for (const step of steps) {
    if (step.js) {
      try {
        const result = await win.webContents.executeJavaScript(step.js, true)
        if (result !== undefined) console.log('[smoke] 脚本返回：', result)
      } catch (e) {
        console.error('[smoke] 脚本执行失败', e)
      }
    }
    await new Promise((r) => setTimeout(r, step.wait ?? 1500))
    const image = await win.webContents.capturePage()
    await fs.writeFile(step.out, image.toPNG())
    console.log(`[smoke] 截图已保存：${step.out}`)
  }
}

function setupSmoke(): void {
  if (!mainWindow) return
  const out = process.env['LUTELIER_SMOKE']
  const stepsFile = process.env['LUTELIER_SMOKE_STEPS_FILE']
  if (!out && !stepsFile) return

  const delay = Number(process.env['LUTELIER_SMOKE_DELAY'] ?? 9000)

  mainWindow.webContents.once('did-finish-load', () => {
    // 自动化截图时固定窗口尺寸，避免右侧内容/系统按钮落在屏幕外。
    // LUTELIER_SMOKE_BOUNDS=宽x高 可覆盖，用来复现真实窗口尺寸下的布局问题
    try {
      const raw = process.env['LUTELIER_SMOKE_BOUNDS']
      const m = raw ? /^(\d+)x(\d+)$/.exec(raw.trim()) : null
      const width = m ? Number(m[1]) : 1080
      const height = m ? Number(m[2]) : 700
      mainWindow!.setBounds({ x: 0, y: 0, width, height })
      const b = mainWindow!.getBounds()
      const overlay =
        typeof (mainWindow as unknown as { getTitleBarOverlay?: () => unknown })
          .getTitleBarOverlay === 'function'
          ? (mainWindow as unknown as { getTitleBarOverlay: () => unknown }).getTitleBarOverlay()
          : 'n/a'
      console.log('[smoke] 窗口', JSON.stringify(b), '内容区', JSON.stringify(mainWindow!.getContentBounds()), '标题栏覆盖', JSON.stringify(overlay))
    } catch (e) {
      console.error('[smoke] setBounds 失败', e)
    }
    setTimeout(async () => {
      try {
        if (stepsFile) {
          const raw = await fs.readFile(stepsFile, 'utf8')
          const steps = JSON.parse(raw) as SmokeStep[]
          await runSmokeSteps(mainWindow!, steps)
        } else if (out) {
          const image = await mainWindow!.webContents.capturePage()
          await fs.writeFile(out, image.toPNG())
          console.log(`[smoke] 截图已保存：${out}`)
        }
      } catch (e) {
        console.error('[smoke] 失败', e)
      } finally {
        app.quit()
      }
    }, delay)
  })
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    backgroundColor: '#141418',
    title: 'LUTelier',
    icon: join(__dirname, '../../resources/icon.png'),
    autoHideMenuBar: true,
    // 自绘标题栏，但保留系统的最小化 / 最大化 / 关闭按钮
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#1b1b21',
      symbolColor: '#e7e7ee',
      height: 42
    },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    // 默认满屏（最大化）。自动化冒烟模式下保持固定尺寸以便截图。
    if (!isSmoke()) mainWindow?.maximize()
    mainWindow?.show()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  registerIpc(mainWindow)
  setupSmoke()
}

app.whenReady().then(async () => {
  getDb()
  // 会话分隔线：排查问题时先看这一行之后的内容
  writeLog(
    'app',
    'info',
    `启动 LUTelier ${app.getVersion()}，userData=${app.getPath('userData')}`
  )
  await seedRoots()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  disposeLutPool()
  closeDb()
})
