/**
 * LUT 运算 worker 池。
 *
 * 全分辨率逐像素的四面体插值在主线程执行会阻塞事件循环（导出进度、取消、
 * 窗口操作全部卡住）。这里用一个固定大小的小池子把计算分给 worker；
 * 任何 worker 异常都会让池子退回主线程内联计算，保证导出不中断。
 */
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { cpus } from 'node:os'
import { app } from 'electron'
import { applyLutRgba8, type LutSampler } from './lutApply'

interface Job {
  width: number
  height: number
  data: Uint8Array
  sampler: LutSampler
  intensity: number
  lutKey: string
  resolve: (out: Uint8Array) => void
  reject: (err: Error) => void
}

interface WorkerReply {
  id: number
  ok: boolean
  data?: ArrayBuffer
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
      return await this.dispatch(data, width, height, sampler, intensity, lutKey)
    } catch (e) {
      // 数据已转移给 worker 时无法回退，只能让该张照片按失败处理
      if (data.byteLength === 0) throw e
      this.fail(e)
      return applyLutRgba8(data, width, height, sampler, intensity)
    }
  }

  dispose(): void {
    this.disposed = true
    this.shutdown()
  }

  /* ------------------------------------------------------------------ */

  private dispatch(
    data: Uint8Array,
    width: number,
    height: number,
    sampler: LutSampler,
    intensity: number,
    lutKey: string
  ): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      this.queue.push({ width, height, data, sampler, intensity, lutKey, resolve, reject })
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
      const needLut = this.workerLut.get(worker) !== job.lutKey
      if (needLut) this.workerLut.set(worker, job.lutKey)
      worker.postMessage(
        {
          id,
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

    if (msg.ok && msg.data) {
      inflight.job.resolve(new Uint8Array(msg.data))
    } else {
      inflight.job.reject(new Error(msg.error ?? 'LUT worker 计算失败'))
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
