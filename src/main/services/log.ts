/**
 * 极简文件日志。
 *
 * 只记录「出问题时需要回看」的事件（缩略图/预览失败、导出失败、上下文丢失等），
 * 不记录常规操作，避免把日志写成访问流水。开发时同时打到终端。
 */
import { app } from 'electron'
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

export type LogLevel = 'info' | 'warn' | 'error'

/** 单文件上限：超过后轮转一份 .1，只保留最近两代 */
const MAX_BYTES = 2 * 1024 * 1024

let dirReady = false
let filePath = ''

function logFilePath(): string {
  if (filePath) return filePath
  const dir = join(app.getPath('userData'), 'logs')
  if (!dirReady) {
    mkdirSync(dir, { recursive: true })
    dirReady = true
  }
  filePath = join(dir, 'lutelier.log')
  return filePath
}

export function logPath(): string {
  return logFilePath()
}

export function writeLog(scope: string, level: LogLevel, message: string): void {
  const line = `${new Date().toISOString()} [${level}] ${scope}: ${message}\n`
  try {
    const file = logFilePath()
    if (existsSync(file) && statSync(file).size > MAX_BYTES) {
      renameSync(file, `${file}.1`)
    }
    appendFileSync(file, line)
  } catch {
    // 写日志失败不能影响主流程
  }
  if (level === 'error') console.error(`[${scope}] ${message}`)
  else if (level === 'warn') console.warn(`[${scope}] ${message}`)
  else console.log(`[${scope}] ${message}`)
}
