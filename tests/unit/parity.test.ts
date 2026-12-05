import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseLut, sampleLut, type ParsedLut } from '@shared/lut-format'
import { applyLutRgba8, toSampler } from '../../src/main/services/lutApply'

/**
 * CPU 实现（lutApply）与参考采样器（lut-format.sampleLut）的一致性测试。
 * GPU 着色器是 lutApply 的逐行对应实现，因此该测试同时约束了两条路径的语义。
 */

function collectCubeFiles(): string[] {
  const root = join(process.cwd(), 'test', 'lut')
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      if (statSync(abs).isDirectory()) walk(abs)
      else if (name.toLowerCase().endsWith('.cube')) out.push(abs)
    }
  }
  walk(root)
  return out
}

function deterministicRandom(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0xffffffff
  }
}

function checkAgreement(lut: ParsedLut, samples: Array<[number, number, number]>): number {
  const sampler = toSampler(lut)
  const src = new Uint8Array(samples.length * 4)
  for (let i = 0; i < samples.length; i++) {
    const [r, g, b] = samples[i]
    src[i * 4] = Math.round(r * 255)
    src[i * 4 + 1] = Math.round(g * 255)
    src[i * 4 + 2] = Math.round(b * 255)
    src[i * 4 + 3] = 255
  }

  const out = applyLutRgba8(src, samples.length, 1, sampler, 1)

  let worst = 0
  for (let i = 0; i < samples.length; i++) {
    // 参考实现输入为 0..1，需使用量化后的 8bit 值，避免因取整造成误判
    const r = src[i * 4] / 255
    const g = src[i * 4 + 1] / 255
    const b = src[i * 4 + 2] / 255
    const [rr, rg, rb] = sampleLut(lut, r, g, b)

    worst = Math.max(
      worst,
      Math.abs(out[i * 4] - clamp8(rr * 255)),
      Math.abs(out[i * 4 + 1] - clamp8(rg * 255)),
      Math.abs(out[i * 4 + 2] - clamp8(rb * 255))
    )
  }
  return worst
}

function clamp8(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)))
}

describe('CPU 与参考采样器一致性', () => {
  const rand = deterministicRandom(20261205)
  const samples: Array<[number, number, number]> = []
  for (let i = 0; i < 400; i++) samples.push([rand(), rand(), rand()])
  // 加入边界与对角取样
  samples.push([0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [1, 0, 0], [0, 1, 0], [0, 0, 1])

  it('恒等 LUT 上两者完全一致', () => {
    const n = 17
    const lines = [`LUT_3D_SIZE ${n}`]
    const hi = n - 1
    for (let b = 0; b < n; b++)
      for (let g = 0; g < n; g++)
        for (let r = 0; r < n; r++) lines.push(`${r / hi} ${g / hi} ${b / hi}`)
    const lut = parseLut(lines.join('\n'), 'identity.cube')
    expect(checkAgreement(lut, samples)).toBeLessThanOrEqual(1)
  })

  it('真实 LUT 上最大差值 ≤ 1/255', () => {
    const files = collectCubeFiles()
    expect(files.length).toBeGreaterThan(0)

    const report: string[] = []
    let worstOverall = 0

    for (const file of files) {
      const lut = parseLut(readFileSync(file, 'utf8'), file)
      const worst = checkAgreement(lut, samples)
      worstOverall = Math.max(worstOverall, worst)
      if (worst > 1) report.push(`${file}: 最大差 ${worst}`)
    }

    expect(report, report.join('\n')).toEqual([])
    expect(worstOverall).toBeLessThanOrEqual(1)
  })

  it('强度 0/1 的端点行为', () => {
    const file = collectCubeFiles()[0]
    const lut = parseLut(readFileSync(file, 'utf8'), file)
    const sampler = toSampler(lut)
    const src = new Uint8Array([10, 120, 240, 255])

    const zero = applyLutRgba8(src, 1, 1, sampler, 0)
    expect(Array.from(zero)).toEqual(Array.from(src))

    const full = applyLutRgba8(src, 1, 1, sampler, 1)
    const ref = sampleLut(lut, 10 / 255, 120 / 255, 240 / 255)
    expect(Math.abs(full[0] - clamp8(ref[0] * 255))).toBeLessThanOrEqual(1)
    expect(Math.abs(full[1] - clamp8(ref[1] * 255))).toBeLessThanOrEqual(1)
    expect(Math.abs(full[2] - clamp8(ref[2] * 255))).toBeLessThanOrEqual(1)
  })
})
