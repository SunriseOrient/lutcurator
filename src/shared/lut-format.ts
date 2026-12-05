/**
 * .cube / .3dl 解析器（纯函数，无 IO）。
 *
 * 内部数据布局：索引 (b * N + g) * N + r，即 **红变化最快**，与 WebGL 3D 纹理
 * 的 x 轴一致，可直接上传。
 *
 *   .cube 文件：红变化最快，与内部布局一致 → 顺序拷贝
 *   .3dl 文件：蓝变化最快，与内部布局相反 → 逐点转置
 */

export type LutFormat = 'cube' | '3dl'

export class ParseError extends Error {
  constructor(
    message: string,
    readonly code: 'format' | 'size' | 'data' | 'unsupported' = 'format'
  ) {
    super(message)
    this.name = 'ParseError'
  }
}

export interface ParsedLut {
  format: LutFormat
  title?: string
  /** 网格边长 N */
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  /** Float32Array，长度 N³×3，索引 (b*N+g)*N+r */
  data: Float32Array
  /** .3dl 推断出的位深；.cube 为 undefined */
  bitDepth?: number
  warnings: string[]
}

const NEUTRALITY_TOLERANCE = 0.02

/* ------------------------------------------------------------------ */
/* 公共                                                               */
/* ------------------------------------------------------------------ */

export function parseLut(text: string, fileName: string): ParsedLut {
  const ext = fileName.toLowerCase().split('.').pop()
  if (ext === 'cube') return parseCube(text)
  if (ext === '3dl') return parse3dl(text)
  throw new ParseError(`不支持的文件扩展名：.${ext}`)
}

/* ------------------------------------------------------------------ */
/* .cube                                                              */
/* ------------------------------------------------------------------ */

export function parseCube(text: string): ParsedLut {
  const src = stripBom(text)
  const lines = src.split(/\r?\n/)

  let title: string | undefined
  let size = 0
  let has1d = false
  let domainMin: [number, number, number] = [0, 0, 0]
  let domainMax: [number, number, number] = [1, 1, 1]
  const warnings: string[] = []

  const nums: number[] = []

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const line = raw.trim()
    if (line.length === 0 || line.charCodeAt(0) === 35 /* # */) continue

    const first = line.charCodeAt(0)
    // 数字行以 '-' '.' 或数字开头
    if (first === 45 /* - */ || first === 46 /* . */ || (first >= 48 && first <= 57)) {
      pushTriple(nums, line, i + 1)
      continue
    }

    // 关键字行
    const sp = line.search(/[\s]/)
    const key = sp < 0 ? line : line.slice(0, sp)
    const rest = sp < 0 ? '' : line.slice(sp + 1).trim()

    switch (key.toUpperCase()) {
      case 'TITLE':
        title = unquote(rest)
        break
      case 'LUT_1D_SIZE':
        has1d = true
        break
      case 'LUT_3D_SIZE': {
        const n = Number(rest)
        if (!Number.isInteger(n) || n < 2) throw new ParseError(`LUT_3D_SIZE 非法：${rest}`, 'size')
        size = n
        break
      }
      case 'DOMAIN_MIN': {
        const v = parseFloats(rest, 3, i + 1)
        domainMin = [v[0], v[1], v[2]]
        break
      }
      case 'DOMAIN_MAX': {
        const v = parseFloats(rest, 3, i + 1)
        domainMax = [v[0], v[1], v[2]]
        break
      }
      case 'LUT_3D_INPUT_RANGE': {
        // 旧式：两个标量，等价于 DOMAIN_MIN / DOMAIN_MAX
        const v = parseFloats(rest, 2, i + 1)
        domainMin = [v[0], v[0], v[0]]
        domainMax = [v[1], v[1], v[1]]
        break
      }
      default:
        // 未知关键字：忽略但记录
        warnings.push(`忽略未知关键字：${key}`)
        break
    }
  }

  if (has1d) throw new ParseError('不支持 1D LUT（LUT_1D_SIZE）', 'unsupported')
  if (size === 0) throw new ParseError('缺少 LUT_3D_SIZE', 'size')

  const expected = size * size * size * 3
  if (nums.length !== expected) {
    throw new ParseError(
      `数据点数量不符：期望 ${expected / 3}（${size}³），实际 ${nums.length / 3}`,
      'size'
    )
  }

  // 红变化最快 → 与内部布局一致，直接顺序拷贝
  const data = new Float32Array(expected)
  data.set(nums)

  const lut: ParsedLut = { format: 'cube', title, size, domainMin, domainMax, data, warnings }
  const deviation = neutralityDeviation(lut)
  if (deviation > NEUTRALITY_TOLERANCE) {
    warnings.push(
      `中性灰偏离 ${deviation.toFixed(3)}（该 LUT 会改变中性色，属于风格化 LUT 的正常表现）`
    )
  }
  return lut
}

/* ------------------------------------------------------------------ */
/* .3dl                                                               */
/* ------------------------------------------------------------------ */

const BIT_DEPTHS: Array<{ max: number; bits: number }> = [
  { max: 255, bits: 8 },
  { max: 1023, bits: 10 },
  { max: 4095, bits: 12 },
  { max: 65535, bits: 16 }
]

export function parse3dl(text: string): ParsedLut {
  const src = stripBom(text)
  const lines = src.split(/\r?\n/)
  const nums: number[] = []
  let maxValue = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (line.length === 0 || line.charCodeAt(0) === 35) continue
    const first = line.charCodeAt(0)
    if (first === 45 || first === 46 || (first >= 48 && first <= 57)) {
      const before = nums.length
      pushTriple(nums, line, i + 1)
      for (let k = before; k < nums.length; k++) {
        if (nums[k] > maxValue) maxValue = nums[k]
      }
    }
  }

  const count = nums.length / 3
  if (count === 0) throw new ParseError('.3dl 文件不含数据', 'data')

  const size = Math.round(Math.cbrt(count))
  if (size < 2 || size * size * size !== count) {
    throw new ParseError(`数据点数量 ${count} 不是立方数，无法确定网格尺寸`, 'size')
  }

  // 位深推断：取能容纳最大值的最高一档
  let bits = 16
  for (const b of BIT_DEPTHS) {
    if (maxValue <= b.max) {
      bits = b.bits
      break
    }
  }
  const scale = Math.pow(2, bits) - 1

  const warnings: string[] = []
  warnings.push(`按最大浮点值 ${maxValue} 推断位深为 ${bits} bit`)

  // 蓝变化最快 → 转置到红变化最快
  const data = new Float32Array(count * 3)
  const N = size
  for (let i = 0; i < count; i++) {
    const b = i % N
    const g = Math.floor(i / N) % N
    const r = Math.floor(i / (N * N))
    const di = (r + g * N + b * N * N) * 3
    const si = i * 3
    data[di] = nums[si] / scale
    data[di + 1] = nums[si + 1] / scale
    data[di + 2] = nums[si + 2] / scale
  }

  const lut: ParsedLut = {
    format: '3dl',
    size,
    domainMin: [0, 0, 0],
    domainMax: [1, 1, 1],
    data,
    bitDepth: bits,
    warnings
  }

  const deviation = neutralityDeviation(lut)
  if (deviation > NEUTRALITY_TOLERANCE) {
    warnings.push(`中性灰偏离 ${deviation.toFixed(3)}（风格化 LUT 的正常表现）`)
  }
  return lut
}

/* ------------------------------------------------------------------ */
/* 采样与校验                                                          */
/* ------------------------------------------------------------------ */

/** 四面体插值取样，索引 (b*N+g)*N+r */
export function sampleLut(lut: ParsedLut, r: number, g: number, b: number): [number, number, number] {
  const N = lut.size
  const hi = N - 1
  const dMin = lut.domainMin
  const dMax = lut.domainMax

  const tr = clamp01((r - dMin[0]) / maxEps(dMax[0] - dMin[0]))
  const tg = clamp01((g - dMin[1]) / maxEps(dMax[1] - dMin[1]))
  const tb = clamp01((b - dMin[2]) / maxEps(dMax[2] - dMin[2]))

  const px = tr * hi
  const py = tg * hi
  const pz = tb * hi

  const x0 = Math.min(Math.floor(px), hi)
  const y0 = Math.min(Math.floor(py), hi)
  const z0 = Math.min(Math.floor(pz), hi)
  const x1 = Math.min(x0 + 1, hi)
  const y1 = Math.min(y0 + 1, hi)
  const z1 = Math.min(z0 + 1, hi)

  const fx = px - x0
  const fy = py - y0
  const fz = pz - z0

  const d = lut.data
  const at = (x: number, y: number, z: number): number => (z * N + y) * N + x
  const c000 = at(x0, y0, z0)
  const c100 = at(x1, y0, z0)
  const c010 = at(x0, y1, z0)
  const c001 = at(x0, y0, z1)
  const c110 = at(x1, y1, z0)
  const c101 = at(x1, y0, z1)
  const c011 = at(x0, y1, z1)
  const c111 = at(x1, y1, z1)

  const out: [number, number, number] = [0, 0, 0]
  for (let ch = 0; ch < 3; ch++) {
    const v000 = d[c000 * 3 + ch]
    const v100 = d[c100 * 3 + ch]
    const v010 = d[c010 * 3 + ch]
    const v001 = d[c001 * 3 + ch]
    const v110 = d[c110 * 3 + ch]
    const v101 = d[c101 * 3 + ch]
    const v011 = d[c011 * 3 + ch]
    const v111 = d[c111 * 3 + ch]

    let res: number
    if (fx >= fy) {
      if (fy >= fz) {
        res = v000 * (1 - fx) + v100 * (fx - fy) + v110 * (fy - fz) + v111 * fz
      } else if (fx >= fz) {
        res = v000 * (1 - fx) + v100 * (fx - fz) + v101 * (fz - fy) + v111 * fy
      } else {
        res = v000 * (1 - fz) + v001 * (fz - fx) + v101 * (fx - fy) + v111 * fy
      }
    } else {
      if (fz >= fy) {
        res = v000 * (1 - fz) + v001 * (fz - fy) + v011 * (fy - fx) + v111 * fx
      } else if (fz >= fx) {
        res = v000 * (1 - fy) + v010 * (fy - fz) + v011 * (fz - fx) + v111 * fx
      } else {
        res = v000 * (1 - fy) + v010 * (fy - fx) + v110 * (fx - fz) + v111 * fz
      }
    }
    out[ch] = res
  }
  return out
}

/** 中性灰输入下各通道的最大偏离（0 表示完全保中性） */
export function neutralityDeviation(lut: ParsedLut): number {
  let worst = 0
  const probes = [0, 0.125, 0.25, 0.5, 0.75, 0.875, 1]
  for (const v of probes) {
    const [r, g, b] = sampleLut(lut, v, v, v)
    const spread = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b))
    if (spread > worst) worst = spread
  }
  return worst
}

/* ------------------------------------------------------------------ */
/* 内部工具                                                            */
/* ------------------------------------------------------------------ */

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

function unquote(s: string): string {
  if (s.length >= 2 && s.charCodeAt(0) === 34 && s.charCodeAt(s.length - 1) === 34) {
    return s.slice(1, -1)
  }
  return s
}

function pushTriple(out: number[], line: string, lineNo: number): void {
  const parts = line.split(/\s+/)
  if (parts.length < 3) throw new ParseError(`第 ${lineNo} 行数据不完整：${line}`, 'data')
  const a = Number(parts[0])
  const b = Number(parts[1])
  const c = Number(parts[2])
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) {
    throw new ParseError(`第 ${lineNo} 行含非法数值：${line}`, 'data')
  }
  out.push(a, b, c)
}

function parseFloats(s: string, n: number, lineNo: number): number[] {
  const parts = s.split(/\s+/).filter(Boolean)
  if (parts.length < n) throw new ParseError(`第 ${lineNo} 行参数不足`, 'format')
  const res: number[] = []
  for (let i = 0; i < n; i++) {
    const v = Number(parts[i])
    if (!Number.isFinite(v)) throw new ParseError(`第 ${lineNo} 行含非法数值`, 'format')
    res.push(v)
  }
  return res
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function maxEps(v: number): number {
  return Math.abs(v) < 1e-6 ? 1e-6 : v
}
