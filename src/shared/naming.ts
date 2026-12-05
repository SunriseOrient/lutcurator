/** 导出文件命名（纯函数，供主进程与测试共用） */

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export function sanitizeFileName(name: string): string {
  let s = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
  s = s.replace(/[\s.]+$/g, '')
  if (s.length === 0) s = 'untitled'
  if (RESERVED.test(s)) s = `_${s}`
  if (s.length > 120) s = s.slice(0, 120)
  return s
}

export function renderNameTemplate(
  template: string,
  vars: { original: string; lut: string; index: number }
): string {
  return (template || '{原名}_{lut}_{n}')
    .replace(/\{原名\}/g, vars.original)
    .replace(/\{lut\}/g, vars.lut)
    .replace(/\{n\}/g, String(vars.index))
}

export function buildExportFileName(
  fileName: string,
  template: string,
  lutSlug: string,
  index: number
): string {
  const dot = fileName.lastIndexOf('.')
  const original = dot > 0 ? fileName.slice(0, dot) : fileName
  const ext = dot > 0 ? fileName.slice(dot) : ''
  const rendered = renderNameTemplate(template, { original, lut: lutSlug, index })
  const safe = sanitizeFileName(rendered)
  return `${safe || original}${ext}`
}
