import { describe, expect, it } from 'vitest'
import { parseCube } from '@shared/lut-format'
import { applyLutRgba8, toSampler } from '../../src/main/services/lutApply'
import { buildExportFileName, sanitizeFileName } from '@shared/naming'

function identityCube(n: number): string {
  const lines = [`LUT_3D_SIZE ${n}`]
  const hi = n - 1
  for (let b = 0; b < n; b++)
    for (let g = 0; g < n; g++)
      for (let r = 0; r < n; r++) lines.push(`${r / hi} ${g / hi} ${b / hi}`)
  return lines.join('\n')
}

describe('CPU LUT 应用', () => {
  it('恒等 LUT + 强度 1 → 输出等于输入', () => {
    const parsed = parseCube(identityCube(33))
    const sampler = toSampler(parsed)
    const src = new Uint8Array([
      0, 0, 0, 255,
      255, 255, 255, 255,
      128, 64, 200, 255,
      10, 250, 90, 255
    ])
    const out = applyLutRgba8(src, 2, 2, sampler, 1)
    for (let i = 0; i < src.length; i++) {
      expect(Math.abs(out[i] - src[i])).toBeLessThanOrEqual(1)
    }
  })

  it('强度 0 → 输出完全等于原图', () => {
    const parsed = parseCube(identityCube(17))
    const sampler = toSampler(parsed)
    const src = new Uint8Array([12, 34, 56, 255, 200, 100, 50, 255])
    const out = applyLutRgba8(src, 2, 1, sampler, 0)
    expect(Array.from(out)).toEqual(Array.from(src))
  })

  it('通道互换 LUT 正确换通道', () => {
    const n = 17
    const lines = [`LUT_3D_SIZE ${n}`]
    const hi = n - 1
    for (let b = 0; b < n; b++)
      for (let g = 0; g < n; g++)
        for (let r = 0; r < n; r++) lines.push(`${b / hi} ${g / hi} ${r / hi}`)
    const sampler = toSampler(parseCube(lines.join('\n')))
    const src = new Uint8Array([255, 0, 0, 255])
    const out = applyLutRgba8(src, 1, 1, sampler, 1)
    // R 输入 255 → 输出 B 通道
    expect(out[0]).toBeLessThanOrEqual(1)
    expect(out[2]).toBeGreaterThanOrEqual(254)
  })

  it('alpha 原样透传', () => {
    const sampler = toSampler(parseCube(identityCube(9)))
    const src = new Uint8Array([1, 2, 3, 77])
    expect(applyLutRgba8(src, 1, 1, sampler, 1)[3]).toBe(77)
  })
})

describe('导出命名模板', () => {
  it('替换三个变量', () => {
    expect(buildExportFileName('DSC_2481.JPG', '{原名}_{lut}_{n}', 'TealOrange', 3)).toBe(
      'DSC_2481_TealOrange_3.JPG'
    )
  })

  it('无模板时使用默认值', () => {
    expect(buildExportFileName('DSC_2481.JPG', '', 'L', 1)).toBe('DSC_2481_L_1.JPG')
  })

  it('清理非法字符', () => {
    expect(sanitizeFileName('a<b>c:d"e/f\\g|h?i*j')).toBe('a_b_c_d_e_f_g_h_i_j')
  })

  it('Windows 保留名加前缀', () => {
    expect(sanitizeFileName('CON')).toBe('_CON')
  })
})
