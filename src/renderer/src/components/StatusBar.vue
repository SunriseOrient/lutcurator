<script setup lang="ts">
import { computed } from 'vue'
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'
import { useTaskStore } from '../stores/task'

const library = useLibraryStore()
const preview = usePreviewStore()
const task = useTaskStore()

const progress = computed(() => {
  const a = task.active
  if (!a || a.total <= 0) return 0
  return Math.round((a.done / a.total) * 100)
})

const thumbProgress = computed(() => {
  const t = task.thumbnail
  if (!t.active || t.total <= 0) return 0
  return Math.round((t.done / t.total) * 100)
})

const kindLabel = computed(() => {
  const k = task.active?.kind
  if (k === 'scan') return '扫描'
  if (k === 'thumbnail') return '缩略图'
  if (k === 'export') return '导出'
  return ''
})

const selectionText = computed(() => {
  if (preview.mode !== 'photo') return ''
  if (preview.selectedPhotoIds.length === 0) return ''
  return `已选 ${preview.selectedPhotoIds.length} / ${preview.filteredPhotos.length}`
})

const photoSummary = computed(() => {
  if (preview.photoRatingFilter.length > 0) {
    return `筛选后 ${preview.filteredPhotos.length} / 共 ${library.photos.length} 张照片`
  }
  return `${library.photos.length} 张照片`
})
</script>

<template>
  <footer class="statusbar">
    <span class="stat">{{ library.luts.length }} 个 LUT</span>
    <span class="sep">·</span>
    <span class="stat">{{ photoSummary }}</span>
    <span v-if="selectionText" class="sep">·</span>
    <span v-if="selectionText" class="stat strong">{{ selectionText }}</span>

    <template v-if="task.active">
      <span class="sep">·</span>
      <span class="stat">{{ kindLabel }} {{ task.active.done }}/{{ task.active.total }}</span>
      <span class="bar"><i :style="{ width: progress + '%' }" /></span>
      <span class="stat">{{ progress }}%</span>
      <span class="filename">{{ task.active.label }}</span>
      <button class="btn ghost tiny" @click="task.cancelActive()">取消</button>
    </template>

    <!-- 缩略图 / 预览纹理生成进度（渲染进程本地任务） -->
    <template v-else-if="task.thumbnail.active">
      <span class="sep">·</span>
      <span class="stat">
        生成缩略图 {{ task.thumbnail.done }}/{{ task.thumbnail.total }}
      </span>
      <span class="bar"><i :style="{ width: thumbProgress + '%' }" /></span>
      <span class="stat">{{ thumbProgress }}%</span>
      <span class="spinner" />
    </template>

    <span class="spacer" />
    <span v-if="task.exportQueue > 0" class="stat">导出队列 {{ task.exportQueue }}</span>
  </footer>
</template>

<style scoped>
.statusbar {
  height: 26px;
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 14px;
  background: var(--panel);
  border-top: 1px solid var(--line);
  font-size: 11px;
  color: var(--text-dim-2);
  overflow: hidden;
}
.stat {
  white-space: nowrap;
}
.stat.strong {
  color: var(--accent);
}
.sep {
  opacity: 0.5;
}
.bar {
  width: 110px;
  height: 4px;
  border-radius: 2px;
  background: var(--panel-3);
  overflow: hidden;
  flex: none;
}
.bar i {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.15s;
}
.spinner {
  width: 10px;
  height: 10px;
  border: 1.5px solid var(--panel-3);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  flex: none;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.filename {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-dim);
}
.tiny {
  padding: 0 7px;
  font-size: 10.5px;
}
.spacer {
  flex: 1;
}
</style>
