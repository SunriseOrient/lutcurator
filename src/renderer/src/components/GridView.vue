<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'
import { useSettingsStore } from '../stores/settings'
import { useTaskStore } from '../stores/task'
import { warmView } from '../gl/engine'
import GridCell from './GridCell.vue'

const library = useLibraryStore()
const preview = usePreviewStore()
const settings = useSettingsStore()
const task = useTaskStore()

const GAP = 12
/** 瀑布流模式下的目标行高（决定每行放几张），随缩略图密度档位变化 */
const MASONRY_GAP = 4

const cellWidth = computed(
  () => ({ small: 186, medium: 268, large: 368 })[settings.thumbDensity]
)

/** 瀑布流模式的目标行高：随缩略图密度档位变化 */
const masonryTargetHeight = computed(
  () => ({ small: 132, medium: 190, large: 268 })[settings.thumbDensity]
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
  /** 该项自身的宽高比 */
  aspect: number
}

/** 瀑布流布局：每项的列位置、纵坐标与缩略图高度 */
interface MasonryPlacement {
  key: string
  left: number
  top: number
  width: number
  height: number
}

const items = computed<Item[]>(() => {
  if (preview.mode === 'lut') {
    const aspect = photoAspect(preview.basePhoto?.width, preview.basePhoto?.height)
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
        lut.status === 'valid' ? 'ok' : lut.status === 'missing' ? 'warn' : ('error' as const),
      aspect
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
    status: 'ok' as const,
    aspect: photoAspect(photo.width, photo.height)
  }))
})

function photoAspect(w?: number, h?: number): number {
  return w && h ? w / h : 3 / 2
}

/**
 * 相片浏览固定采用 Justified（群晖 Photos 风格）布局，不提供切换。
 * LUT 浏览模式所有单元是同一张照片，保持等宽网格。
 */
const useMasonry = computed(() => preview.mode === 'photo')

/* ------------------------------------------------------------------ */
/* 瀑布流布局                                                          */
/* ------------------------------------------------------------------ */

const scrollRef = ref<HTMLDivElement | null>(null)
const containerWidth = ref(0)
const placements = ref<Map<string, MasonryPlacement>>(new Map())

/**
 * Justified 布局（行内对齐）：
 * 依次把图片装进一行，直到该行按目标行高排布后宽度超过容器；
 * 然后按容器实际宽度反算这一行的高度，使整行正好填满左右边界。
 * 行内每张图按自身比例缩放，因此不会有留白；
 * 顺序严格保持从左到右、从上到下，符合按时间浏览的直觉。
 */
function layoutMasonry(): void {
  const el = scrollRef.value
  if (!el || !useMasonry.value) {
    placements.value = new Map()
    containerHeight.value = 0
    return
  }
  const avail = el.clientWidth - 28 // 减去左右 padding
  if (avail <= 0) return

  const targetH = masonryTargetHeight.value

  // 1. 分行：累加比例，直到按目标行高排出的宽度超过容器
  const rows: Item[][] = []
  let row: Item[] = []
  let aspectSum = 0
  for (const item of items.value) {
    row.push(item)
    aspectSum += item.aspect
    const rowWidth = aspectSum * targetH + MASONRY_GAP * (row.length - 1)
    if (rowWidth >= avail) {
      rows.push(row)
      row = []
      aspectSum = 0
    }
  }
  if (row.length > 0) rows.push(row)

  // 2. 每行按实际宽度反算高度，整行填满
  let top = 0
  const map = new Map<string, MasonryPlacement>()
  for (const r of rows) {
    const gapTotal = MASONRY_GAP * (r.length - 1)
    const sum = r.reduce((s, i) => s + i.aspect, 0)
    const thumbH = (avail - gapTotal) / sum
    let left = 0
    for (const item of r) {
      const w = item.aspect * thumbH
      map.set(item.key, {
        key: item.key,
        left,
        top,
        width: w,
        height: thumbH
      })
      left += w + MASONRY_GAP
    }
    top += thumbH + CAPTION_H + MASONRY_GAP
  }

  placements.value = map
  containerHeight.value = Math.max(0, top - MASONRY_GAP)
}

const containerHeight = ref(0)
const CAPTION_H = 26

let resizeObs: ResizeObserver | null = null

onMounted(() => {
  if (scrollRef.value) {
    resizeObs = new ResizeObserver(() => {
      containerWidth.value = scrollRef.value?.clientWidth ?? 0
      layoutMasonry()
    })
    resizeObs.observe(scrollRef.value)
  }
})

onUnmounted(() => {
  resizeObs?.disconnect()
})

watch(
  () => [items.value, useMasonry.value, cellWidth.value, masonryTargetHeight.value],
  () => {
    void nextTick(() => layoutMasonry())
  },
  { immediate: true }
)

/** 视图变化时预热纹理，并把进度报到状态栏 */
watch(
  () => [
    preview.mode,
    preview.basePhotoId,
    preview.effectiveLutId,
    preview.filteredLuts.map((l) => l.id).join(','),
    library.photos.map((p) => p.id).join(','),
    settings.gridTextureSize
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

    void warmView(photoIds, lutIds, settings.gridTextureSize, (p) => {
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
  <div ref="scrollRef" class="grid-wrap">
    <div v-if="items.length === 0" class="empty">
      <div class="empty-title">{{ emptyText }}</div>
    </div>

    <!-- 瀑布流（Justified）：按行填满宽度，行内按比例缩放 -->
    <div
      v-else-if="useMasonry"
      class="masonry"
      :style="{ height: containerHeight + 'px' }"
    >
      <div
        v-for="item in items"
        :key="item.key"
        class="masonry-item"
        :style="{
          left: (placements.get(item.key)?.left ?? 0) + 'px',
          top: (placements.get(item.key)?.top ?? 0) + 'px',
          width: (placements.get(item.key)?.width ?? cellWidth) + 'px'
        }"
      >
        <GridCell
          :photo-id="item.photoId"
          :lut-id="item.lutId"
          :intensity="preview.intensity"
          :label="item.label"
          :sublabel="item.sublabel"
          :selected="item.selected"
          :active="item.active"
          :focused="preview.focusIndex === item.index"
          :width="placements.get(item.key)?.width ?? cellWidth"
          :aspect="item.aspect"
          :thumb-height="placements.get(item.key)?.height"
          :status="item.status"
          @open="onOpen(item, $event)"
        />
      </div>
    </div>

    <!-- 统一网格 -->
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
        :aspect="item.aspect"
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
.masonry {
  position: relative;
}
.masonry-item {
  position: absolute;
  /* 瀑布流下单元宽度各不相同，标题栏需要按实际宽度排版 */
  min-width: 0;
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
