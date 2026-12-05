import type { TaskKind, TaskProgress, TaskResult } from '@shared/types'

type Emit = (channel: string, payload: TaskProgress | TaskResult) => void

export interface Task {
  id: number
  kind: TaskKind
  total: number
  done: number
  label: string
  cancelled: boolean
  controller: AbortController
}

export type TaskLike = Task

let seq = 0
let emit: Emit = () => {}

export function setTaskEmitter(fn: Emit): void {
  emit = fn
}

const tasks = new Map<number, Task>()

export function createTask(kind: TaskKind, total = 0): Task {
  const task: Task = {
    id: ++seq,
    kind,
    total,
    done: 0,
    label: '',
    cancelled: false,
    controller: new AbortController()
  }
  tasks.set(task.id, task)
  return task
}

let lastPush = 0
export function reportProgress(task: Task, label: string, force = false): void {
  task.label = label
  const now = Date.now()
  if (!force && now - lastPush < 100) return
  lastPush = now
  emit('task:progress', {
    taskId: task.id,
    kind: task.kind,
    total: task.total,
    done: task.done,
    label,
    cancellable: true
  })
}

export function setTotal(task: Task, total: number): void {
  task.total = total
}

export function completeTask(task: Task, failed = 0, message?: string): void {
  tasks.delete(task.id)
  emit('task:done', {
    taskId: task.id,
    kind: task.kind,
    ok: !task.cancelled && failed === 0,
    cancelled: task.cancelled,
    done: task.done,
    failed,
    message
  })
}

export function cancelTask(id: number): boolean {
  const task = tasks.get(id)
  if (!task) return false
  task.cancelled = true
  task.controller.abort()
  return true
}

export function isCancelled(task: Task): boolean {
  return task.cancelled || task.controller.signal.aborted
}
