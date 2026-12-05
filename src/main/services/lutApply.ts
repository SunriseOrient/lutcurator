/**
 * CPU 版 LUT 应用。必须与 renderer/gl/shaders.ts 的 sampleTetrahedral 逐步等价，
 * 否则预览与导出不一致（parity 测试会失败）。
 */

export interface LutSampler {
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  /** (b*N+g)*N+r */
  data: Float32Array
}

export function toSampler(lut: {
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  data: Float32Array | ArrayBuffer
}): LutSampler {
  const data = lut.data instanceof Float32Array ? lut.data : new Float32Array(lut.data)
  return {
    size: lut.size,
    domainMin: lut.domainMin,
    domainMax: lut.domainMax,
    data
  }
}

const fr = Math.fround

/**
 * @param src RGBA8 交错（长度 = w*h*4），alpha 原样透传
 * @returns RGBA8 交错
 */
export function applyLutRgba8(
  src: Uint8Array,
  width: number,
  height: number,
  lut: LutSampler,
  intensity: number
): Uint8Array {
  const out = new Uint8Array(src.length)
  const n = lut.size
  const hi = n - 1
  const d = lut.data
  const dMin = lut.domainMin
  const dMax = lut.domainMax
  const invR = 1 / maxEps(dMax[0] - dMin[0])
  const invG = 1 / maxEps(dMax[1] - dMin[1])
  const invB = 1 / maxEps(dMax[2] - dMin[2])
  const t = fr(intensity)

  const total = width * height
  for (let p = 0; p < total; p++) {
    const i = p * 4
    const r = src[i] / 255
    const g = src[i + 1] / 255
    const b = src[i + 2] / 255

    const tr = clamp01((r - dMin[0]) * invR)
    const tg = clamp01((g - dMin[1]) * invG)
    const tb = clamp01((b - dMin[2]) * invB)

    const px = tr * hi
    const py = tg * hi
    const pz = tb * hi

    const x0 = Math.min(px | 0, hi)
    const y0 = Math.min(py | 0, hi)
    const z0 = Math.min(pz | 0, hi)
    const x1 = Math.min(x0 + 1, hi)
    const y1 = Math.min(y0 + 1, hi)
    const z1 = Math.min(z0 + 1, hi)

    const fx = fr(px - x0)
    const fy = fr(py - y0)
    const fz = fr(pz - z0)

    const i000 = ((z0 * n + y0) * n + x0) * 3
    const i100 = ((z0 * n + y0) * n + x1) * 3
    const i010 = ((z0 * n + y1) * n + x0) * 3
    const i001 = ((z1 * n + y0) * n + x0) * 3
    const i110 = ((z0 * n + y1) * n + x1) * 3
    const i101 = ((z1 * n + y0) * n + x1) * 3
    const i011 = ((z1 * n + y1) * n + x0) * 3
    const i111 = ((z1 * n + y1) * n + x1) * 3

    const o0 = tetra(d, i000, i100, i010, i001, i110, i101, i011, i111, fx, fy, fz, 0)
    const o1 = tetra(d, i000, i100, i010, i001, i110, i101, i011, i111, fx, fy, fz, 1)
    const o2 = tetra(d, i000, i100, i010, i001, i110, i101, i011, i111, fx, fy, fz, 2)

    out[i] = to8(r + (o0 - r) * t)
    out[i + 1] = to8(g + (o1 - g) * t)
    out[i + 2] = to8(b + (o2 - b) * t)
    out[i + 3] = src[i + 3]
  }
  return out
}

function tetra(
  d: Float32Array,
  i000: number,
  i100: number,
  i010: number,
  i001: number,
  i110: number,
  i101: number,
  i011: number,
  i111: number,
  fx: number,
  fy: number,
  fz: number,
  ch: number
): number {
  const v000 = d[i000 + ch]
  const v100 = d[i100 + ch]
  const v010 = d[i010 + ch]
  const v001 = d[i001 + ch]
  const v110 = d[i110 + ch]
  const v101 = d[i101 + ch]
  const v011 = d[i011 + ch]
  const v111 = d[i111 + ch]

  if (fx >= fy) {
    if (fy >= fz) {
      return v000 * (1 - fx) + v100 * (fx - fy) + v110 * (fy - fz) + v111 * fz
    } else if (fx >= fz) {
      return v000 * (1 - fx) + v100 * (fx - fz) + v101 * (fz - fy) + v111 * fy
    }
    return v000 * (1 - fz) + v001 * (fz - fx) + v101 * (fx - fy) + v111 * fy
  }
  if (fz >= fy) {
    return v000 * (1 - fz) + v001 * (fz - fy) + v011 * (fy - fx) + v111 * fx
  }
  if (fz >= fx) {
    return v000 * (1 - fy) + v010 * (fy - fz) + v011 * (fz - fx) + v111 * fx
  }
  return v000 * (1 - fy) + v010 * (fy - fx) + v110 * (fx - fz) + v111 * fz
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function to8(v: number): number {
  const x = Math.round(clamp01(v) * 255)
  return x < 0 ? 0 : x > 255 ? 255 : x
}

function maxEps(v: number): number {
  return Math.abs(v) < 1e-6 ? 1e-6 : v
}
