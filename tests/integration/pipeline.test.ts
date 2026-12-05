import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseLut } from '@shared/lut-format'
import { applyLutRgba8, toSampler } from '../../src/main/services/lutApply'

const IMAGE_DIR = join(process.cwd(), 'test', 'image', '2026-06-02')
const LUT_DIR = join(process.cwd(), 'test', 'lut', '精选')

function firstImage(): string {
  const name = readdirSync(IMAGE_DIR).find((n) => /\.jpe?g$/i.test(n))
  if (!name) throw new Error('测试图片缺失')
  return join(IMAGE_DIR, name)
}

function firstLut(): string {
  const name = readdirSync(LUT_DIR).find((n) => /\.cube$/i.test(n))
  if (!name) throw new Error('测试 LUT 缺失')
  return join(LUT_DIR, name)
}

async function decode(path: string, maxSize?: number): Promise<{
  data: Buffer
  width: number
  height: number
}> {
  let pipe = sharp(path).rotate().toColourspace('srgb')
  if (maxSize) pipe = pipe.resize(maxSize, maxSize, { fit: 'inside' })
  const { data, info } = await pipe.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

describe('端到端像素管线', () => {
  it('解码 → LUT → 编码 全链路可用', async () => {
    const img = await decode(firstImage(), 1024)
    expect(img.width).toBeGreaterThan(0)

    const lut = parseLut(readFileSync(firstLut(), 'utf8'), firstLut())
    const sampler = toSampler(lut)

    const graded = applyLutRgba8(new Uint8Array(img.data), img.width, img.height, sampler, 1)

    const jpeg = await sharp(graded, {
      raw: { width: img.width, height: img.height, channels: 4 }
    })
      .jpeg({ quality: 90 })
      .toBuffer()

    expect(jpeg.length).toBeGreaterThan(1000)

    const round = await sharp(jpeg).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    expect(round.info.width).toBe(img.width)
    expect(round.info.height).toBe(img.height)
  })

  it('同一 LUT 在预览分辨率与全分辨率下结果一致（缩放不改变色调）', async () => {
    const lut = parseLut(readFileSync(firstLut(), 'utf8'), firstLut())
    const sampler = toSampler(lut)

    const small = await decode(firstImage(), 512)
    const large = await decode(firstImage(), 1600)

    const a = applyLutRgba8(new Uint8Array(small.data), small.width, small.height, sampler, 1)
    const b = applyLutRgba8(new Uint8Array(large.data), large.width, large.height, sampler, 1)

    const mean = (arr: Uint8Array): [number, number, number] => {
      let r = 0
      let g = 0
      let bl = 0
      const n = arr.length / 4
      for (let i = 0; i < arr.length; i += 4) {
        r += arr[i]
        g += arr[i + 1]
        bl += arr[i + 2]
      }
      return [r / n, g / n, bl / n]
    }

    const ma = mean(a)
    const mb = mean(b)
    // 缩略图的平均色应与全分辨率接近（允许强边缘混叠带来的偏差）
    for (let c = 0; c < 3; c++) {
      expect(Math.abs(ma[c] - mb[c])).toBeLessThan(12)
    }
  })

  it('全分辨率（6000×3376）单张处理在 8 秒内完成', async () => {
    const img = await decode(firstImage())
    const lut = parseLut(readFileSync(firstLut(), 'utf8'), firstLut())
    const sampler = toSampler(lut)

    const start = Date.now()
    const out = applyLutRgba8(new Uint8Array(img.data), img.width, img.height, sampler, 1)
    const elapsed = Date.now() - start

    // eslint-disable-next-line no-console
    console.log(
      `全分辨率 ${img.width}×${img.height} 处理耗时 ${elapsed}ms（${(out.length / 1e6).toFixed(1)}MB）`
    )
    expect(out.length).toBe(img.data.length)
    expect(elapsed).toBeLessThan(8000)
  })

  it('EXIF 方向被应用（rotate 后尺寸与方向标记一致）', async () => {
    const meta = await sharp(firstImage()).metadata()
    expect(meta.width).toBeGreaterThan(0)
    // 旋转后输出的宽高应为像素存储宽高（orientation 5-8 时互换）
    const rotated = await sharp(firstImage()).rotate().metadata()
    if ((meta.orientation ?? 1) >= 5) {
      expect(rotated.width).toBe(meta.height)
    } else {
      expect(rotated.width).toBe(meta.width)
    }
  })
})
