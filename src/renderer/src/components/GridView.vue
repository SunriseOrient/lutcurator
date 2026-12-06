<script setup lang="ts">
import { computed, watch } from 'vue'
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'
import { useSettingsStore } from '../stores/settings'
import { useTaskStore } from '../stores/task'
import { warmView, GRID_TEXTURE_SIZE } from '../gl/engine'
import GridCell from './GridCell.vue'

const library = useLibraryStore()
const preview = usePreviewStore()
const settings = useSettingsStore()
const task = useTaskStore()

const cellWidth = computed(
  () => ({ small: 186, medium: 268, large: 368 })[settings.thumbDensity]
)

const columns = computed(() => `repeat(auto-fill, minmax(${cellWidth.value}px, 1fr))`)

/**
 * 缩略图宽高比。
 * LUT 浏览：所有单元是同一张照片，直接跟随它的真实比例。
 * 相片浏览：取第一张照片的比例作为统一格子比例（同一次拍摄通常一致），
 * 遇到比例不同的照片由渲染器做留边处理，不会拉伸。
 */
const cellAspect = computed(() => {
  const pick = (w?: number, h?: number): number => (w && h ? w / h : 3 / 2)
  if (preview.mode === 'lut') {
    const p = preview.basePhoto
    return pick(p?.width, p?.height)
  }
  const first = library.photos[0]
  return pick(first?.width, first?.height)
})

interface Item {
  key: string
  index: number
  photoId: number | null
  lutId: number | null
  label: string
  sublabel?: string
  selected: boolean
  active: boolean
  status: 'ok' | 'warn' | 'error'
}

const items = computed<Item[]>(() => {
  if (preview.mode === 'lut') {
    return preview.filteredLuts.map((lut, index) => ({
      key: `lut-${lut.id}`,
      index,
      photoId: preview.basePhotoId,
      lutId: preview.bypassLut ? null : lut.id,
      label: lut.name,
      sublabel: lut.size ? `${lut.size}³` : undefined,
      selected: false,
      active: preview.effectiveLutId === lut.id,
      status:
        lut.status === 'valid' ? 'ok' : lut.status === 'missing' ? 'warn' : ('error' as const)
    }))
  }
  return library.photos.map((photo, index) => ({
    key: `photo-${photo.id}`,
    index,
    photoId: photo.id,
    lutId: preview.bypassLut ? null : preview.effectiveLutId,
    label: photo.name,
    selected: preview.selectedPhotoIds.includes(photo.id),
    active: preview.basePhotoId === photo.id,
    status: 'ok' as const
  }))
})

/** 视图变化时预热纹理，并把进度报到状态栏 */
watch(
  () => [
    preview.mode,
    preview.basePhotoId,
    preview.effectiveLutId,
    preview.filteredLuts.map((l) => l.id).join(','),
    library.photos.map((p) => p.id).join(',')
  ],
  () => {
    const photoIds =
      preview.mode === 'lut'
        ? preview.basePhotoId != null
          ? [preview.basePhotoId]
          : []
        : library.photos.map((p) => p.id)

    const lutIds =
      preview.mode === 'lut'
        ? preview.filteredLuts.filter((l) => l.status === 'valid').map((l) => l.id)
        : preview.effectiveLutId != null
          ? [preview.effectiveLutId]
          : []

    if (photoIds.length === 0) {
      task.setThumbnailProgress(0, 0, false)
      return
    }

    void warmView(photoIds, lutIds, GRID_TEXTURE_SIZE, (p) => {
      task.setThumbnailProgress(p.done, p.total, p.active)
    })
  },
  { immediate: true }
)

const emptyText = computed(() => {
  if (preview.mode === 'lut') {
    if (library.luts.length === 0) return '还没有 LUT。请在左栏添加 LUT 目录。'
    if (preview.filteredLuts.length === 0) return '当前标签筛选下没有 LUT。'
    if (preview.basePhotoId == null) return '请在左栏照片树中选择一张照片作为底图。'
    return '暂无内容'
  }
  if (library.photos.length === 0) return '当前目录下没有照片。'
  return '暂无内容'
})

function onOpen(item: Item, ev: MouseEvent): void {
  preview.setFocus(item.index, items.value.length)

  if (preview.mode === 'lut') {
    if (item.lutId != null) preview.openCompare(item.lutId)
    return
  }
  // 相片浏览模式
  if (ev.ctrlKey || ev.metaKey) {
    if (item.photoId != null) preview.togglePhotoSelection(item.photoId, 'toggle')
    return
  }
  if (ev.shiftKey) {
    if (item.photoId != null) preview.togglePhotoSelection(item.photoId, 'range')
    return
  }
  if (item.photoId != null) {
    preview.setBasePhoto(item.photoId)
    preview.togglePhotoSelection(item.photoId, 'single')
    if (preview.effectiveLutId != null) preview.openCompare(preview.effectiveLutId)
  }
}
</script>

<template>
  <div class="grid-wrap">
    <div v-if="items.length === 0" class="empty">
      <div class="empty-title">{{ emptyText }}</div>
    </div>
    <div v-else class="grid" :style="{ gridTemplateColumns: columns }">
      <GridCell
        v-for="item in items"
        :key="item.key"
        :photo-id="item.photoId"
        :lut-id="item.lutId"
        :intensity="preview.intensity"
        :label="item.label"
        :sublabel="item.sublabel"
        :selected="item.selected"
        :active="item.active"
        :focused="preview.focusIndex === item.index"
        :width="cellWidth"
        :aspect="cellAspect"
        :status="item.status"
        @open="onOpen(item, $event)"
      />
    </div>
  </div>
</template>

<style scoped>
.grid-wrap {
  flex: 1;
  overflow-y: auto;
  min-height: 0;
  padding: 14px;
}
.grid {
  display: grid;
  gap: 12px;
  align-content: start;
}
.empty {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.empty-title {
  color: var(--text-dim-2);
  font-size: 13px;
}
</style>
