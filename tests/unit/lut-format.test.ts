import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  parseCube,
  parse3dl,
  parseLut,
  sampleLut,
  neutralityDeviation,
  ParseError
} from '@shared/lut-format'

/* ---------------- 构造器 ---------------- */

/** 生成恒等 .cube 文本（红变化最快） */
function buildIdentityCube(n: number): string {
  const lines = [`TITLE "identity ${n}"`, `LUT_3D_SIZE ${n}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1']
  const hi = n - 1
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        lines.push(`${r / hi} ${g / hi} ${b / hi}`)
      }
    }
  }
  return lines.join('\n')
}

/** 生成恒等 .3dl 文本（蓝变化最快） */
function buildIdentity3dl(n: number): string {
  const lines: string[] = ['# identity 3dl']
  const hi = n - 1
  for (let r = 0; r < n; r++) {
    for (let g = 0; g < n; g++) {
      for (let b = 0; b < n; b++) {
        lines.push(
          `${Math.round((r / hi) * 255)} ${Math.round((g / hi) * 255)} ${Math.round((b / hi) * 255)}`
        )
      }
    }
  }
  return lines.join('\n')
}

/** 非恒等但对角线（红→绿、蓝→红）以验证通道不被张冠李戴 */
function buildChannelSwapCube(n: number): string {
  const lines = [`LUT_3D_SIZE ${n}`]
  const hi = n - 1
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        // 输出 = (b, g, r)，即 R/B 互换
        lines.push(`${b / hi} ${g / hi} ${r / hi}`)
      }
    }
  }
  return lines.join('\n')
}

/* ---------------- .cube ---------------- */

describe('.cube 解析', () => {
  it('解析恒等 LUT 并保持中性', () => {
    const lut = parseCube(buildIdentityCube(33))
    expect(lut.size).toBe(33)
    expect(lut.data.length).toBe(33 ** 3 * 3)
    expect(neutralityDeviation(lut)).toBeLessThan(1e-4)
  })

  it('采样恒等 LUT 返回输入值', () => {
    const lut = parseCube(buildIdentityCube(17))
    const probes: Array<[number, number, number]> = [
      [0, 0, 0],
      [1, 1, 1],
      [0.5, 0.5, 0.5],
      [0.25, 0.6, 0.8],
      [0.9, 0.1, 0.42]
    ]
    for (const [r, g, b] of probes) {
      const [or, og, ob] = sampleLut(lut, r, g, b)
      expect(or).toBeCloseTo(r, 4)
      expect(og).toBeCloseTo(g, 4)
      expect(ob).toBeCloseTo(b, 4)
    }
  })

  it('红变化最快：索引位置与通道对应', () => {
    const n = 4
    const lut = parseCube(buildChannelSwapCube(n))
    // 网格点 (r=3,g=0,b=0) 的输出应为 (0,0,1)
    const idx = (0 * n + 0) * n + 3
    expect(lut.data[idx * 3]).toBeCloseTo(0, 5)
    expect(lut.data[idx * 3 + 2]).toBeCloseTo(1, 5)
  })

  it('读取 DOMAIN_MIN / DOMAIN_MAX', () => {
    const n = 3
    const lines = ['LUT_3D_SIZE 3', 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 2 2 2']
    for (let i = 0; i < n ** 3; i++) lines.push('0 0 0')
    const lut = parseCube(lines.join('\n'))
    expect(lut.domainMax).toEqual([2, 2, 2])
  })

  it('忽略注释与空行', () => {
    const text = ['# comment', '', 'LUT_3D_SIZE 2', '', '# x', '0 0 0', '1 0 0', '0 1 0', '1 1 0',
      '0 0 1', '1 0 1', '0 1 1', '1 1 1', ''].join('\n')
    const lut = parseCube(text)
    expect(lut.size).toBe(2)
    expect(lut.data.length).toBe(24)
  })

  it('数据点数量不符时抛出 ParseError', () => {
    const text = ['LUT_3D_SIZE 2', '0 0 0', '1 1 1'].join('\n')
    expect(() => parseCube(text)).toThrow(ParseError)
  })

  it('拒绝 1D LUT', () => {
    const text = ['LUT_1D_SIZE 16', '0 0 0'].join('\n')
    expect(() => parseCube(text)).toThrow(/1D/)
  })
})

/* ---------------- .3dl ---------------- */

describe('.3dl 解析', () => {
  it('转置正确：恒等 3dl 采样仍为恒等', () => {
    const lut = parse3dl(buildIdentity3dl(17))
    expect(lut.size).toBe(17)
    const probes: Array<[number, number, number]> = [
      [0.2, 0.4, 0.6],
      [0.9, 0.1, 0.3],
      [1, 1, 1]
    ]
    for (const [r, g, b] of probes) {
      const [or, og, ob] = sampleLut(lut, r, g, b)
      expect(or).toBeCloseTo(r, 2)
      expect(og).toBeCloseTo(g, 2)
      expect(ob).toBeCloseTo(b, 2)
    }
  })

  it('蓝变化最快：网格点 (r=1,g=0,b=0) 映射正确', () => {
    const n = 4
    const lut = parse3dl(buildIdentity3dl(n))
    const idx = (0 * n + 0) * n + 3 // r=3,g=0,b=0
    expect(lut.data[idx * 3]).toBeCloseTo(1, 2)
    expect(lut.data[idx * 3 + 1]).toBeCloseTo(0, 2)
    expect(lut.data[idx * 3 + 2]).toBeCloseTo(0, 2)
  })

  it('推断 8bit 位深', () => {
    const lut = parse3dl(buildIdentity3dl(8))
    expect(lut.bitDepth).toBe(8)
  })

  it('非立方数抛出 ParseError', () => {
    const lines = Array.from({ length: 10 }, () => '0 0 0')
    expect(() => parse3dl(lines.join('\n'))).toThrow(ParseError)
  })
})

/* ---------------- 真实数据 ---------------- */

describe('真实 LUT 数据', () => {
  const root = join(process.cwd(), 'test', 'lut')

  function collect(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      if (statSync(abs).isDirectory()) out.push(...collect(abs))
      else if (name.toLowerCase().endsWith('.cube')) out.push(abs)
    }
    return out
  }

  it('全部 .cube 均可解析且尺寸合法', () => {
    const files = collect(root)
    expect(files.length).toBeGreaterThan(0)

    let ok = 0
    const failures: string[] = []
    for (const file of files) {
      try {
        const lut = parseLut(readFileSync(file, 'utf8'), file)
        expect(lut.size).toBeGreaterThanOrEqual(2)
        expect(lut.data.length).toBe(lut.size ** 3 * 3)
        // 真实创作型 LUT 允许超出 [0,1]（HDR 余量 / 色域扩展），只校验有限且在合理区间
        for (let i = 0; i < lut.data.length; i += 997) {
          const v = lut.data[i]
          expect(Number.isFinite(v)).toBe(true)
          expect(v).toBeGreaterThanOrEqual(-0.5)
          expect(v).toBeLessThanOrEqual(2.0)
        }
        ok++
      } catch (e) {
        failures.push(`${file}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    expect(failures, failures.join('\n')).toEqual([])
    expect(ok).toBe(files.length)
  })

  it('记录各网格尺寸分布（信息性）', () => {
    const files = collect(root)
    const dist = new Map<number, number>()
    for (const file of files) {
      const lut = parseLut(readFileSync(file, 'utf8'), file)
      dist.set(lut.size, (dist.get(lut.size) ?? 0) + 1)
    }
    // eslint-disable-next-line no-console
    console.log('LUT 尺寸分布:', Object.fromEntries(dist))
    expect(dist.size).toBeGreaterThan(0)
  })
})
