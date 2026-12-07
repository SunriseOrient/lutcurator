<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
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
    return {
      name: '名称',
      createdAt: '加入时间',
      lastUsedAt: '最近使用',
      custom: '自定义',
      rating: '评分'
    }[library.lutSort]
  }
  return { takenAt: '拍摄时间', name: '名称', addedAt: '加入时间', rating: '评分' }[
    library.photoSort
  ]
})

const densityLabel = computed(
  () => ({ small: '小', medium: '标准', large: '大' })[settings.thumbDensity]
)

function cycleSort(): void {
  if (preview.mode === 'lut') {
    const order: Array<typeof library.lutSort> = ['name', 'createdAt', 'lastUsedAt', 'rating']
    const i = order.indexOf(library.lutSort)
    void library.setLutSort(order[(i + 1) % order.length])
  } else {
    const order: Array<typeof library.photoSort> = ['takenAt', 'name', 'addedAt', 'rating']
    const i = order.indexOf(library.photoSort)
    void library.setPhotoSort(order[(i + 1) % order.length])
  }
}

function cycleDensity(): void {
  const order: Array<'small' | 'medium' | 'large'> = ['small', 'medium', 'large']
  const i = order.indexOf(settings.thumbDensity)
  void settings.patch({ thumbDensity: order[(i + 1) % order.length] })
}

/* ------------------------------------------------------------------ */
/* 评分筛选：两个模式各自独立；数值 0 表示未评分                        */
/* ------------------------------------------------------------------ */

const ratingOptions = [
  { value: 0, label: '未评分' },
  { value: 1, label: '1 ★' },
  { value: 2, label: '2 ★' },
  { value: 3, label: '3 ★' },
  { value: 4, label: '4 ★' },
  { value: 5, label: '5 ★' }
] as const

const filterOpen = ref(false)
const rootRef = ref<HTMLElement | null>(null)

const ratingFilter = computed(() =>
  preview.mode === 'lut' ? preview.lutRatingFilter : preview.photoRatingFilter
)
const activeCount = computed(() => ratingFilter.value.length)

function toggleFilter(value: number): void {
  if (preview.mode === 'lut') preview.toggleLutRatingFilter(value)
  else preview.togglePhotoRatingFilter(value)
}

function clearFilter(): void {
  if (preview.mode === 'lut') preview.clearLutRatingFilter()
  else preview.clearPhotoRatingFilter()
}

function onDocPointerDown(e: PointerEvent): void {
  if (!filterOpen.value) return
  const root = rootRef.value
  if (root && !root.contains(e.target as Node)) filterOpen.value = false
}

function onDocKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && filterOpen.value) filterOpen.value = false
}

// 切换模式后筛选条件换成另一套，下拉保持展开会让人误以为条件没切换
watch(
  () => preview.mode,
  () => {
    filterOpen.value = false
  }
)

onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown)
  document.addEventListener('keydown', onDocKeydown)
})
onUnmounted(() => {
  document.removeEventListener('pointerdown', onDocPointerDown)
  document.removeEventListener('keydown', onDocKeydown)
})
</script>

<template>
  <div class="toolbar">
    <span class="subject">{{ subject }}</span>
    <span class="spacer" />

    <div ref="rootRef" class="rating-filter">
      <button
        class="btn ghost"
        :class="{ on: activeCount > 0 }"
        :aria-expanded="filterOpen"
        @click="filterOpen = !filterOpen"
      >
        评分<span v-if="activeCount > 0"> · {{ activeCount }}</span>
        <span class="caret">▾</span>
      </button>
      <div v-if="filterOpen" class="popover">
        <label v-for="opt in ratingOptions" :key="opt.value" class="option">
          <input
            type="checkbox"
            :checked="ratingFilter.includes(opt.value)"
            @change="toggleFilter(opt.value)"
          />
          <span>{{ opt.label }}</span>
        </label>
        <div class="popover-foot">
          <button class="btn ghost tiny" :disabled="activeCount === 0" @click="clearFilter">
            清除筛选
          </button>
        </div>
      </div>
    </div>

    <button class="btn ghost" @click="cycleSort">排序：{{ sortLabel }}</button>
    <button class="btn ghost" @click="cycleDensity">缩略图：{{ densityLabel }}</button>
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

.rating-filter {
  position: relative;
  flex: none;
}
.caret {
  font-size: 9px;
  margin-left: 3px;
  opacity: 0.7;
}
.btn.on {
  color: var(--accent);
}

.popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  min-width: 132px;
  padding: 6px;
  background: var(--panel-2);
  border: 1px solid var(--line);
  border-radius: 6px;
  box-shadow: var(--shadow);
}
.option {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 12px;
  color: var(--text-dim);
  cursor: pointer;
  white-space: nowrap;
}
.option:hover {
  background: var(--panel-3);
  color: var(--text);
}
.option input {
  accent-color: var(--accent);
}
.popover-foot {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--line-soft);
  display: flex;
  justify-content: flex-end;
}
.tiny {
  padding: 0 7px;
  font-size: 10.5px;
}
</style>
