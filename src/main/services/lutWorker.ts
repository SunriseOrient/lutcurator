/**
 * LUT worker：承担把全分辨率逐像素的 CPU 计算（导出）与 LUT 文件读取/解析
 * 移出主进程的工作。算法与解析都复用共享实现，保证与主进程 / 测试一致。
 */
import { parentPort } from 'node:worker_threads'
import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import { parseLut, ParseError } from '@shared/lut-format'
import { applyLutRgba8, toSampler, type LutSampler } from './lutApply'

interface GradeMessage {
  id: number
  kind: 'grade'
  width: number
  height: number
  data: ArrayBuffer
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  /** 同一批导出只有首条消息携带 lutData，后续按 key 复用 */
  lutKey: string
  lutData?: Float32Array
  intensity: number
}

interface ParseMessage {
  id: number
  kind: 'parse'
  path: string
  fileName: string
}

type TaskMessage = GradeMessage | ParseMessage

const samplers = new Map<string, LutSampler>()

parentPort?.on('message', async (msg: TaskMessage) => {
  try {
    if (msg.kind === 'parse') {
      let buf: Buffer
      try {
        buf = await fs.readFile(msg.path)
      } catch (e) {
        parentPort!.postMessage({
          id: msg.id,
          ok: false,
          stage: 'read',
          error: e instanceof Error ? e.message : String(e)
        })
        return
      }

      const hash = createHash('sha256').update(buf).digest('hex').slice(0, 32)
      let parsed
      try {
        parsed = parseLut(buf.toString('utf8'), msg.fileName)
      } catch (e) {
        parentPort!.postMessage({
          id: msg.id,
          ok: false,
          stage: 'parse',
          hash,
          code: e instanceof ParseError ? e.code : undefined,
          error: e instanceof Error ? e.message : String(e)
        })
        return
      }

      const data = parsed.data.buffer as ArrayBuffer
      parentPort!.postMessage(
        {
          id: msg.id,
          ok: true,
          parsed: {
            hash,
            format: parsed.format,
            title: parsed.title,
            size: parsed.size,
            domainMin: parsed.domainMin,
            domainMax: parsed.domainMax,
            warnings: parsed.warnings,
            bitDepth: parsed.bitDepth,
            data
          }
        },
        [data]
      )
      return
    }

    let sampler = samplers.get(msg.lutKey)
    if (msg.lutData) {
      sampler = toSampler({
        size: msg.size,
        domainMin: msg.domainMin,
        domainMax: msg.domainMax,
        data: msg.lutData
      })
      samplers.set(msg.lutKey, sampler)
    }
    if (!sampler) throw new Error(`worker 缺少 LUT 数据：${msg.lutKey}`)

    const out = applyLutRgba8(
      new Uint8Array(msg.data),
      msg.width,
      msg.height,
      sampler,
      msg.intensity
    )
    const buffer = out.buffer as ArrayBuffer
    parentPort!.postMessage({ id: msg.id, ok: true, data: buffer }, [buffer])
  } catch (e) {
    parentPort!.postMessage({
      id: msg.id,
      ok: false,
      error: e instanceof Error ? e.message : String(e)
    })
  }
})
