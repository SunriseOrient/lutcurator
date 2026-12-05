import { defineStore } from 'pinia'
import type { TaskProgress, TaskResult } from '@shared/types'

export interface ActiveTask extends TaskProgress {
  startedAt: number
}

export const useTaskStore = defineStore('task', {
  state: () => ({
    active: null as ActiveTask | null,
    lastMessage: '' as string,
    lastFailed: 0 as number,
    exportQueue: 0 as number,
    /** 缩略图/预览纹理生成进度（渲染进程本地任务，不走主进程队列） */
    thumbnail: { done: 0, total: 0, active: false },
    toasts: [] as Array<{ id: number; text: string; kind: 'info' | 'error' }>
  }),

  actions: {
    bind(): void {
      window.lutelier.events.onTaskProgress((p) => {
        this.active = { ...p, startedAt: this.active?.taskId === p.taskId ? this.active.startedAt : Date.now() }
        if (p.kind === 'export') this.exportQueue = Math.max(0, p.total - p.done)
      })
      window.lutelier.events.onTaskDone((r: TaskResult) => {
        if (this.active?.taskId === r.taskId) this.active = null
        if (r.kind === 'export') this.exportQueue = 0
        if (!r.ok && !r.cancelled) {
          this.lastFailed = r.failed
          this.lastMessage = r.message ?? ''
          this.toast(`导出完成：成功 ${r.done}，失败 ${r.failed}`, 'error')
        } else if (r.kind === 'export') {
          this.toast(
            r.cancelled ? `已取消（已完成 ${r.done}）` : `导出完成：${r.done} 个文件`,
            'info'
          )
        }
        if (r.kind === 'scan' && r.cancelled) this.toast('扫描已取消', 'info')
      })
    },

    setThumbnailProgress(done: number, total: number, active: boolean): void {
      this.thumbnail = { done, total, active }
    },

    toast(text: string, kind: 'info' | 'error' = 'info'): void {
      const id = Date.now() + Math.random()
      this.toasts.push({ id, text, kind })
      setTimeout(() => {
        this.toasts = this.toasts.filter((t) => t.id !== id)
      }, 4000)
    },

    async cancelActive(): Promise<void> {
      if (!this.active) return
      await window.lutelier.exporter.cancel(this.active.taskId)
    }
  }
})
