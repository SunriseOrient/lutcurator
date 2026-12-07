/**
 * LUT 运算 worker：把全分辨率逐像素的 CPU 计算移出主进程，
 * 避免导出时事件循环被占满（进度不更新、取消无响应）。
 * 算法复用 lutApply.ts，保证与预览 / 测试完全一致。
 */
import { parentPort } from 'node:worker_threads'
import { applyLutRgba8, toSampler } from './lutApply'

interface TaskMessage {
  id: number
  width: number
  height: number
  data: ArrayBuffer
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  lutData: Float32Array
  intensity: number
}

parentPort?.on('message', (msg: TaskMessage) => {
  try {
    const sampler = toSampler({
      size: msg.size,
      domainMin: msg.domainMin,
      domainMax: msg.domainMax,
      data: msg.lutData
    })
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
