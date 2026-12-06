<script setup lang="ts">
import { computed } from 'vue'
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'
import { useSettingsStore } from '../stores/settings'

const library = useLibraryStore()
const preview = usePreviewStore()
const settings = useSettingsStore()

defineEmits<{ export: [] }>()

const subject = computed(() => {
  if (preview.mode === 'lut') {
    return preview.basePhoto?.name ?? '未选择照片'
  }
  return preview.effectiveLut?.name ?? '未选择 LUT'
})

const sortLabel = computed(() => {
  if (preview.mode === 'lut') {
    return { name: '名称', createdAt: '加入时间', lastUsedAt: '最近使用', custom: '自定义' }[
      library.lutSort
    ]
  }
  return { takenAt: '拍摄时间', name: '名称', addedAt: '加入时间' }[library.photoSort]
})

const densityLabel = computed(
  () => ({ small: '小', medium: '标准', large: '大' })[settings.thumbDensity]
)

function cycleSort(): void {
  if (preview.mode === 'lut') {
    const order: Array<typeof library.lutSort> = ['name', 'createdAt', 'lastUsedAt']
    const i = order.indexOf(library.lutSort)
    void library.setLutSort(order[(i + 1) % order.length])
  } else {
    const order: Array<typeof library.photoSort> = ['takenAt', 'name', 'addedAt']
    const i = order.indexOf(library.photoSort)
    void library.setPhotoSort(order[(i + 1) % order.length])
  }
}

function cycleDensity(): void {
  const order: Array<'small' | 'medium' | 'large'> = ['small', 'medium', 'large']
  const i = order.indexOf(settings.thumbDensity)
  void settings.patch({ thumbDensity: order[(i + 1) % order.length] })
}

const layoutLabel = computed(
  () => (settings.photoLayout === 'masonry' ? '瀑布流' : '网格')
)

function cycleLayout(): void {
  void settings.patch({
    photoLayout: settings.photoLayout === 'masonry' ? 'grid' : 'masonry'
  })
}
</script>

<template>
  <div class="toolbar">
    <span class="subject">{{ subject }}</span>
    <span class="spacer" />
    <button class="btn ghost" @click="cycleSort">排序：{{ sortLabel }}</button>
    <button class="btn ghost" @click="cycleDensity">缩略图：{{ densityLabel }}</button>
    <button
      class="btn ghost"
      :disabled="preview.mode !== 'photo'"
      :title="
        preview.mode === 'photo'
          ? '切换相片浏览的布局'
          : '瀑布流仅适用于相片浏览（同一张照片的 LUT 对比天然等比例）'
      "
      @click="cycleLayout"
    >
      布局：{{ layoutLabel }}
    </button>
  </div>
</template>

<style scoped>
.toolbar {
  height: 36px;
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 14px;
  background: var(--panel);
  border-bottom: 1px solid var(--line-soft);
}
.subject {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 50%;
}
.spacer {
  flex: 1;
}
</style>
