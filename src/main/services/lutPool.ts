/**
 * LUT worker 池，承担两类重活：
 *
 * 1. grade —— 全分辨率逐像素的四面体插值。放在主线程会阻塞事件循环
 *    （导出进度、取消、窗口操作全部卡住）。
 * 2. parse —— 读取并解析 .cube / .3dl。库常放在网络盘上，大文件读取与
 *    20 万行文本解析同样会让主进程失去响应。
 *
 * 任何 worker 异常都会让池子退回主线程内联计算，保证功能不中断。
 */
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { cpus } from 'node:os'
import { app } from 'electron'
import type { ParsedLut } from '@shared/lut-format'
import { applyLutRgba8, type LutSampler } from './lutApply'

export interface ParsedLutSamples {
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  data: Float32Array
}

export interface ParsedLutFile {
  hash: string
  parsed: ParsedLut
}

/** worker 端读取/解析失败的分类，供调用方区分「文件读不到」与「格式不合法」 */
export class LutWorkerError extends Error {
  stage?: 'read' | 'parse'
  code?: string
  hash?: string
}

interface GradeJob {
  kind: 'grade'
  width: number
  height: number
  data: Uint8Array
  sampler: LutSampler
  intensity: number
  lutKey: string
  resolve: (out: Uint8Array) => void
  reject: (err: Error) => void
}

interface ParseJob {
  kind: 'parse'
  path: string
  fileName: string
  resolve: (result: ParsedLutFile) => void
  reject: (err: Error) => void
}

type Job = GradeJob | ParseJob

interface WorkerReply {
  id: number
  ok: boolean
  data?: ArrayBuffer
  parsed?: {
    hash: string
    format: 'cube' | '3dl'
    title?: string
    size: number
    domainMin: [number, number, number]
    domainMax: [number, number, number]
    warnings: string[]
    bitDepth?: number
    data: ArrayBuffer
  }
  stage?: 'read' | 'parse'
  code?: string
  hash?: string
  error?: string
}

const DEFAULT_POOL_SIZE = Math.max(1, Math.min(4, cpus().length - 1))

export class LutWorkerPool {
  readonly size: number
  private workers = new Set<Worker>()
  private idle: Worker[] = []
  private queue: Job[] = []
  private inflight = new Map<Worker, { id: number; job: Job }>()
  /** 每个 worker 当前缓存的 LUT id：同一批导出只需首次发送 LUT 数据 */
  private workerLut = new Map<Worker, string>()
  private nextId = 1
  private broken = false
  private disposed = false

  constructor(size = DEFAULT_POOL_SIZE) {
    this.size = Math.max(1, size)
  }

  async grade(
    data: Uint8Array,
    width: number,
    height: number,
    sampler: LutSampler,
    intensity: number,
    lutKey = ''
  ): Promise<Uint8Array> {
    if (this.broken || this.disposed) {
      return applyLutRgba8(data, width, height, sampler, intensity)
    }
    try {
      return await this.dispatchGrade(data, width, height, sampler, intensity, lutKey)
    } catch (e) {
      // 数据已转移给 worker 时无法回退，只能让该张照片按失败处理
      if (data.byteLength === 0) throw e
      this.fail(e)
      return applyLutRgba8(data, width, height, sampler, intensity)
    }
  }

  /** 在 worker 中读取、哈希并解析 LUT 文件（网络盘读取 + 大文本解析都不阻塞主进程） */
  async parse(path: string, fileName: string): Promise<ParsedLutFile> {
    if (this.broken || this.disposed) throw new Error('LUT worker 不可用')
    return this.dispatchParse(path, fileName)
  }

  dispose(): void {
    this.disposed = true
    this.shutdown()
  }

  /* ------------------------------------------------------------------ */

  private dispatchGrade(
    data: Uint8Array,
    width: number,
    height: number,
    sampler: LutSampler,
    intensity: number,
    lutKey: string
  ): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      this.queue.push({ kind: 'grade', width, height, data, sampler, intensity, lutKey, resolve, reject })
      this.pump()
    })
  }

  private dispatchParse(path: string, fileName: string): Promise<ParsedLutFile> {
    return new Promise<ParsedLutFile>((resolve, reject) => {
      this.queue.push({ kind: 'parse', path, fileName, resolve, reject })
      this.pump()
    })
  }

  private pump(): void {
    if (this.disposed || this.broken) return
    while (this.queue.length > 0) {
      let worker = this.idle.pop()
      if (!worker) {
        if (this.workers.size >= this.size) return
        worker = this.spawn()
      }
      const job = this.queue.shift()!
      const id = this.nextId++
      this.inflight.set(worker, { id, job })

      if (job.kind === 'parse') {
        worker.postMessage({ id, kind: 'parse', path: job.path, fileName: job.fileName })
        continue
      }

      const needLut = this.workerLut.get(worker) !== job.lutKey
      if (needLut) this.workerLut.set(worker, job.lutKey)
      worker.postMessage(
        {
          id,
          kind: 'grade',
          width: job.width,
          height: job.height,
          data: job.data.buffer,
          size: job.sampler.size,
          domainMin: job.sampler.domainMin,
          domainMax: job.sampler.domainMax,
          lutKey: job.lutKey,
          lutData: needLut ? job.sampler.data : undefined,
          intensity: job.intensity
        },
        [job.data.buffer as ArrayBuffer]
      )
    }
  }

  private spawn(): Worker {
    const worker = new Worker(workerScriptPath())
    // 空闲 worker 不应阻止进程退出
    worker.unref()
    worker.on('message', (msg: WorkerReply) => this.onMessage(worker, msg))
    worker.on('error', (e) => this.fail(e))
    worker.on('exit', (code) => {
      if (code !== 0) this.fail(new Error(`LUT worker 退出：${code}`))
    })
    this.workers.add(worker)
    return worker
  }

  private onMessage(worker: Worker, msg: WorkerReply): void {
    const inflight = this.inflight.get(worker)
    if (!inflight || inflight.id !== msg.id) return
    this.inflight.delete(worker)
    this.idle.push(worker)

    const job = inflight.job
    if (!msg.ok) {
      const err = new LutWorkerError(msg.error ?? 'LUT worker 处理失败')
      err.stage = msg.stage
      err.code = msg.code
      err.hash = msg.hash
      job.reject(err)
    } else if (job.kind === 'grade') {
      if (msg.data) job.resolve(new Uint8Array(msg.data))
      else job.reject(new Error('LUT worker 未返回图像数据'))
    } else {
      const p = msg.parsed
      if (!p) {
        job.reject(new Error('LUT worker 未返回解析数据'))
      } else {
        job.resolve({
          hash: p.hash,
          parsed: {
            format: p.format,
            title: p.title,
            size: p.size,
            domainMin: p.domainMin,
            domainMax: p.domainMax,
            data: new Float32Array(p.data),
            warnings: p.warnings,
            bitDepth: p.bitDepth
          }
        })
      }
    }
    this.pump()
  }

  private fail(err: unknown): void {
    if (this.broken) return
    this.broken = true
    const error = err instanceof Error ? err : new Error(String(err))
    for (const { job } of this.inflight.values()) job.reject(error)
    this.inflight.clear()
    for (const job of this.queue) job.reject(error)
    this.queue = []
    this.shutdown()
  }

  private shutdown(): void {
    for (const worker of this.workers) {
      this.inflight.delete(worker)
      void worker.terminate()
    }
    this.workers.clear()
    this.idle = []
    this.workerLut.clear()
  }
}

/**
 * 打包后 worker 需要从 asar 外加载：Electron 的 worker_threads 对 asar 内
 * 脚本的支持并不稳定，构建配置已把 out/main 解包到 app.asar.unpacked。
 */
function workerScriptPath(): string {
  const p = join(__dirname, 'lutWorker.js')
  if (!app.isPackaged) return p
  return p.replace('app.asar', 'app.asar.unpacked')
}

let pool: LutWorkerPool | null = null

export function getLutPool(): LutWorkerPool {
  if (!pool) pool = new LutWorkerPool()
  return pool
}

export function disposeLutPool(): void {
  pool?.dispose()
  pool = null
}
