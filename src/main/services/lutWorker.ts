/**
 * LUT 运算 worker：把全分辨率逐像素的 CPU 计算移出主进程，
 * 避免导出时事件循环被占满（进度不更新、取消无响应）。
 * 算法复用 lutApply.ts，保证与预览 / 测试完全一致。
 */
import { parentPort } from 'node:worker_threads'
import { applyLutRgba8, toSampler, type LutSampler } from './lutApply'

interface TaskMessage {
  id: number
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

const samplers = new Map<string, LutSampler>()

parentPort?.on('message', (msg: TaskMessage) => {
  try {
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
