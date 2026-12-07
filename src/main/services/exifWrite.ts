import exifr from 'exifr'

/**
 * sharp 的 withMetadata({ exif }) 只接受「按 IFD 分组的对象」，不接受原始 EXIF Buffer。
 * 这里用 exifr 解析出常用字段，再按 sharp 期望的结构重组。
 *
 * 复制范围：拍摄设备、镜头、拍摄时间、版权/作者、曝光参数。非常用私有标签不复制。
 */
export interface SharpExif {
  IFD0?: Record<string, unknown>
  IFD1?: Record<string, unknown>
  EXIF?: Record<string, unknown>
}

// 只保留纯字符串语义的字段：sharp 的 EXIF 写入器对数值型标签要求字符串形式，
// 混用类型会直接抛错。分辨率/方向等由输出管线自行写入，无需复制。
const IFD0_FIELDS = [
  'Make',
  'Model',
  'Software',
  'ImageDescription',
  'Artist',
  'Copyright'
] as const

const EXIF_FIELDS = [
  'DateTimeOriginal',
  'DateTimeDigitized',
  'OffsetTime',
  'OffsetTimeOriginal',
  'ExposureTime',
  'FNumber',
  'ExposureProgram',
  'ISOSpeedRatings',
  'ShutterSpeedValue',
  'ApertureValue',
  'ExposureBiasValue',
  'MeteringMode',
  'Flash',
  'FocalLength',
  'FocalLengthIn35mmFormat',
  'LensMake',
  'LensModel',
  'LensSerialNumber',
  'ColorSpace'
] as const

/** EXIF 有理数统一写成 "分子/分母" 或小数，sharp 对数值标签也要求字符串 */
function formatNumber(v: number): string {
  if (Number.isInteger(v)) return String(v)
  return v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
}

/** EXIF 日期格式：YYYY:MM:DD HH:MM:SS */
function toExifDate(v: unknown): string | undefined {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${v.getUTCFullYear()}:${p(v.getUTCMonth() + 1)}:${p(v.getUTCDate())} ${p(
      v.getUTCHours()
    )}:${p(v.getUTCMinutes())}:${p(v.getUTCSeconds())}`
  }
  if (typeof v === 'string' && v.trim()) return v.trim()
  return undefined
}

const EXIFR_OPTIONS = {
  tiff: true,
  exif: true,
  translateValues: false,
  reviveValues: true
} as const

/** 从 sharp metadata() 已读出的 EXIF Buffer 解析，省掉再一次打开文件 */
export async function readSharpExifBuffer(exif: Buffer | undefined): Promise<SharpExif | null> {
  if (!exif || exif.length === 0) return null
  try {
    const raw = (await exifr.parse(exif, EXIFR_OPTIONS)) as Record<string, unknown> | undefined
    return buildSharpExif(raw)
  } catch {
    return null
  }
}

export async function readSharpExif(absPath: string): Promise<SharpExif | null> {
  let raw: Record<string, unknown> | undefined
  try {
    raw = (await exifr.parse(absPath, EXIFR_OPTIONS)) as Record<string, unknown> | undefined
  } catch {
    return null
  }
  return buildSharpExif(raw)
}

function buildSharpExif(raw: Record<string, unknown> | undefined | null): SharpExif | null {
  if (!raw) return null

  const IFD0: Record<string, unknown> = {}
  for (const key of IFD0_FIELDS) {
    const v = raw[key]
    if (typeof v === 'string' && v.trim()) IFD0[key] = v.trim()
  }

  const EXIF: Record<string, unknown> = {}
  for (const key of EXIF_FIELDS) {
    const v = raw[key]
    if (v == null) continue
    if (key.startsWith('Date') || key.startsWith('Offset')) {
      const s = toExifDate(v)
      if (s) EXIF[key] = s
    } else if (typeof v === 'number') {
      EXIF[key] = formatNumber(v)
    } else if (typeof v === 'string' && v.trim()) {
      EXIF[key] = v.trim()
    }
  }

  if (Object.keys(IFD0).length === 0 && Object.keys(EXIF).length === 0) return null
  return { IFD0, EXIF }
}
