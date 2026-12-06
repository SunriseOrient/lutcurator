/**
 * 从 docs/photo.svg 生成应用图标：
 *   resources/icon.svg  组合后的矢量图标（黑底 + 白色照片图形）
 *   resources/icon.png  1024×1024，供 Linux/打包使用
 *   resources/icon.ico  Windows 多尺寸图标
 *
 * 应用图标使用固定黑底 + 白图形，保证在亮色/暗色任务栏上都可见；
 * 界面内的同一图形由 photo.svg 作为 CSS mask + currentColor 渲染，跟随主题变色。
 *
 * 用法：node scripts/make-icon.mjs
 */
import sharp from 'sharp'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const source = readFileSync(join(root, 'docs/photo.svg'), 'utf8')
const inner = source
  .replace(/^[\s\S]*?<svg[^>]*>/, '')
  .replace(/<\/svg>[\s\S]*$/, '')
  .replace(/\sfill="[^"]*"/g, '')

const SCALE = 0.68
const OFFSET = ((1024 - 1024 * SCALE) / 2).toFixed(2)

const composed = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <rect width="1024" height="1024" rx="232" fill="#0a0a0b" />
  <g transform="translate(${OFFSET} ${OFFSET}) scale(${SCALE})" fill="#f4f3ef">${inner}</g>
</svg>
`

writeFileSync(join(root, 'resources/icon.svg'), composed)
const svg = Buffer.from(composed)

async function render(size) {
  return sharp(svg)
    .resize(size, size, { fit: 'fill' })
    .png({ compressionLevel: 9 })
    .toBuffer()
}

const png = await render(1024)
writeFileSync(join(root, 'resources/icon.png'), png)

const sizes = [16, 24, 32, 48, 64, 128, 256]
const images = await Promise.all(sizes.map(render))

// ICO：6 字节目录头 + 每张图 16 字节目录项 + PNG 数据
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(images.length, 4)

const entries = Buffer.alloc(16 * images.length)
let offset = header.length + entries.length
images.forEach((img, i) => {
  const p = i * 16
  const dim = sizes[i] === 256 ? 0 : sizes[i] // 0 表示 256
  entries.writeUInt8(dim, p)
  entries.writeUInt8(dim, p + 1)
  entries.writeUInt8(0, p + 2)
  entries.writeUInt8(0, p + 3)
  entries.writeUInt16LE(1, p + 4)
  entries.writeUInt16LE(32, p + 6)
  entries.writeUInt32LE(img.length, p + 8)
  entries.writeUInt32LE(offset, p + 12)
  offset += img.length
})

writeFileSync(
  join(root, 'resources/icon.ico'),
  Buffer.concat([header, entries, ...images])
)

console.log(`icon.png ${png.length} bytes, icon.ico ${offset} bytes`)
