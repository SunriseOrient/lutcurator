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
const CAPTION_H = 26
/** 视口上下各多渲染一屏，滚动时减少白块 */
const OVERSCAN = 600

const cellWidth = computed(
  () => ({ small: 186, medium: 268, large: 368 })[settings.thumbDensity]
)

/** 瀑布流模式的目标行高：随缩略图密度档位变化 */
const masonryTargetHeight = computed(
  () => ({ small: 132, medium: 190, large: 268 })[settings.thumbDensity]
)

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
interface Placement {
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
  // Set 查询：选择集合很大时避免每项都 includes 一次
  const selected = preview.selectedPhotoSet
  return library.photos.map((photo, index) => ({
    key: `photo-${photo.id}`,
    index,
    photoId: photo.id,
    lutId: preview.bypassLut ? null : preview.effectiveLutId,
    label: photo.name,
    selected: selected.has(photo.id),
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
/* 布局（绝对定位 + 视口裁剪）                                          */
/* ------------------------------------------------------------------ */

const scrollRef = ref<HTMLDivElement | null>(null)
const viewportW = ref(0)
const viewportH = ref(0)
const scrollTop = ref(0)

let measureFrame = 0
function scheduleMeasure(): void {
  if (measureFrame) return
  measureFrame = requestAnimationFrame(() => {
    measureFrame = 0
    const el = scrollRef.value
    if (!el) return
    viewportW.value = el.clientWidth
    viewportH.value = el.clientHeight
    scrollTop.value = el.scrollTop
  })
}

function onScroll(): void {
  scheduleMeasure()
}

const layout = computed<{ map: Map<string, Placement>; height: number }>(() => {
  const list = items.value
  const avail = viewportW.value - 28 // 减去左右 padding
  if (avail <= 0 || list.length === 0) {
    return { map: new Map(), height: 0 }
  }

  const map = new Map<string, Placement>()

  if (useMasonry.value) {
    // Justified：依次装行，行内按比例缩放后正好填满容器宽度
    const targetH = masonryTargetHeight.value
    const rows: Item[][] = []
    let row: Item[] = []
    let aspectSum = 0
    for (const item of list) {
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

    let top = 0
    for (const r of rows) {
      const gapTotal = MASONRY_GAP * (r.length - 1)
      const sum = r.reduce((s, i) => s + i.aspect, 0)
      const thumbH = (avail - gapTotal) / sum
      let left = 0
      for (const item of r) {
        const w = item.aspect * thumbH
        map.set(item.key, { key: item.key, left, top, width: w, height: thumbH })
        left += w + MASONRY_GAP
      }
      top += thumbH + CAPTION_H + MASONRY_GAP
    }
    return { map, height: Math.max(0, top - MASONRY_GAP) }
  }

  // 等宽网格：与 CSS grid auto-fill 的列数计算一致
  const cw = cellWidth.value
  const cols = Math.max(1, Math.floor((avail + GAP) / (cw + GAP)))
  const actualW = (avail - GAP * (cols - 1)) / cols
  const thumbH = actualW / cellAspect.value
  const stepY = thumbH + CAPTION_H + GAP
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    const rowIdx = Math.floor(i / cols)
    const col = i % cols
    map.set(item.key, {
      key: item.key,
      left: col * (actualW + GAP),
      top: rowIdx * stepY,
      width: actualW,
      height: thumbH
    })
  }
  const rows = Math.ceil(list.length / cols)
  return { map, height: Math.max(0, rows * stepY - GAP) }
})

/** 只把视口附近（上下各一屏）的单元交给 Vue，大目录不再挂载上千个 canvas */
const visible = computed<Array<{ item: Item; p: Placement }>>(() => {
  const { map } = layout.value
  const top = scrollTop.value - OVERSCAN
  const bottom = scrollTop.value + viewportH.value + OVERSCAN
  const out: Array<{ item: Item; p: Placement }> = []
  for (const item of items.value) {
    const p = map.get(item.key)
    if (!p) continue
    if (p.top > bottom) break // 布局按 top 递增，后面的项都可以跳过
    if (p.top + p.height + CAPTION_H < top) continue
    out.push({ item, p })
  }
  return out
})

let resizeObs: ResizeObserver | null = null

onMounted(() => {
  const el = scrollRef.value
  if (!el) return
  viewportW.value = el.clientWidth
  viewportH.value = el.clientHeight
  scrollTop.value = el.scrollTop
  resizeObs = new ResizeObserver(() => scheduleMeasure())
  resizeObs.observe(el)
})

onUnmounted(() => {
  resizeObs?.disconnect()
  if (measureFrame) cancelAnimationFrame(measureFrame)
  if (warmTimer) clearTimeout(warmTimer)
})

/* ------------------------------------------------------------------ */
/* 预热：只加载可视区需要的照片 / LUT                                    */
/* ------------------------------------------------------------------ */

const warmTargets = computed(() => {
  const photoIds: number[] = []
  const lutIds: number[] = []
  if (preview.mode === 'lut') {
    if (preview.basePhotoId != null) photoIds.push(preview.basePhotoId)
    for (const { item } of visible.value) {
      if (item.lutId != null) lutIds.push(item.lutId)
    }
  } else {
    for (const { item } of visible.value) {
      if (item.photoId != null) photoIds.push(item.photoId)
    }
    if (preview.effectiveLutId != null) lutIds.push(preview.effectiveLutId)
  }
  return { photoIds, lutIds }
})

const warmSignature = computed(
  () => `${warmTargets.value.photoIds.join(',')}|${warmTargets.value.lutIds.join(',')}`
)

let warmTimer: ReturnType<typeof setTimeout> | null = null

watch(
  () => [
    preview.mode,
    preview.basePhotoId,
    preview.effectiveLutId,
    warmSignature.value,
    settings.gridTextureSize
  ],
  () => {
    if (warmTimer) clearTimeout(warmTimer)
    // 滚动时可视集合会连续变化，防抖后再预热，避免反复启动/放弃加载队列
    warmTimer = setTimeout(() => {
      warmTimer = null
      const { photoIds, lutIds } = warmTargets.value
      if (photoIds.length === 0) {
        task.setThumbnailProgress(0, 0, false)
        return
      }
      void warmView(photoIds, lutIds, settings.gridTextureSize, (p) => {
        task.setThumbnailProgress(p.done, p.total, p.active)
      })
    }, 200)
  },
  { immediate: true }
)

/* 键盘导航时把焦点单元滚动到可视区 */
watch(
  () => preview.focusIndex,
  () => {
    const item = items.value[preview.focusIndex]
    const el = scrollRef.value
    if (!item || !el) return
    const p = layout.value.map.get(item.key)
    if (!p) return
    const top = p.top
    const bottom = p.top + p.height + CAPTION_H
    if (top < el.scrollTop) el.scrollTop = top
    else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight
    scheduleMeasure()
  }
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

// 布局变化后补一次测量（例如从空列表切换到有数据）
watch(
  () => items.value.length,
  () => void nextTick(() => scheduleMeasure())
)
</script>

<template>
  <div ref="scrollRef" class="grid-wrap" @scroll.passive="onScroll">
    <div v-if="items.length === 0" class="empty">
      <div class="empty-title">{{ emptyText }}</div>
    </div>

    <!-- 等宽网格 / 瀑布流共用绝对定位容器：只渲染可视区附近的单元 -->
    <div v-else class="masonry" :style="{ height: layout.height + 'px' }">
      <div
        v-for="cell in visible"
        :key="cell.item.key"
        class="masonry-item"
        :style="{
          left: cell.p.left + 'px',
          top: cell.p.top + 'px',
          width: cell.p.width + 'px'
        }"
      >
        <GridCell
          :photo-id="cell.item.photoId"
          :lut-id="cell.item.lutId"
          :intensity="preview.intensity"
          :label="cell.item.label"
          :sublabel="cell.item.sublabel"
          :selected="cell.item.selected"
          :active="cell.item.active"
          :focused="preview.focusIndex === cell.item.index"
          :width="cell.p.width"
          :aspect="cell.item.aspect"
          :thumb-height="cell.p.height"
          :status="cell.item.status"
          @open="onOpen(cell.item, $event)"
        />
      </div>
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
