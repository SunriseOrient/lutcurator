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

/**
 * 密度档位统一按「单元宽度」定义（需求 FR-BROWSE.14）：
 * 小 186 / 标准 268 / 大 368。
 * LUT 浏览与相片浏览都必须以它为准，避免同一档位在不同模式下大小不一致。
 */
const cellWidth = computed(
  () => ({ small: 186, medium: 268, large: 368 })[settings.thumbDensity]
)

/**
 * 缩略图宽高比。
 * LUT 浏览：所有单元是同一张照片，直接跟随它的真实比例。
 * 相片浏览：取第一张照片的比例作为基准比例（排序后列表的锚点）。
 */
const cellAspect = computed(() => {
  const pick = (w?: number, h?: number): number => (w && h ? w / h : 3 / 2)
  if (preview.mode === 'lut') {
    const p = preview.basePhoto
    return pick(p?.width, p?.height)
  }
  const first = preview.filteredPhotos[0]
  return pick(first?.width, first?.height)
})


interface Item {
  key: string
  index: number
  photoId: number | null
  /** LUT 浏览模式下的 LUT id；相片浏览模式为 null */
  lutId: number | null
  label: string
  status: 'ok' | 'warn' | 'error'
  /** 0–5 星 */
  rating: number
  /** 无效/缺失的 LUT 只显示星级、禁止点击 */
  ratingDisabled: boolean
  /** 该项自身的宽高比 */
  aspect: number
}

/**
 * 列表项只依赖「数据本身」，不依赖当前选中 / 生效 LUT / 底图。
 * 这样点击选择、切换 LUT 时不会重建上万个对象，只会让可视单元重新渲染。
 */
const items = computed<Item[]>(() => {
  if (preview.mode === 'lut') {
    const aspect = photoAspect(preview.basePhoto?.width, preview.basePhoto?.height)
    return preview.filteredLuts.map((lut, index) => ({
      key: `lut-${lut.id}`,
      index,
      // 底图 id 在渲染时取 preview.basePhotoId，避免点选照片时重建整张 LUT 列表
      photoId: null,
      lutId: lut.id,
      label: lut.name,
      status:
        lut.status === 'valid' ? 'ok' : lut.status === 'missing' ? 'warn' : ('error' as const),
      rating: lut.rating,
      ratingDisabled: lut.status !== 'valid',
      aspect
    }))
  }
  return preview.filteredPhotos.map((photo, index) => ({
    key: `photo-${photo.id}`,
    index,
    photoId: photo.id,
    lutId: null,
    label: photo.name,
    status: 'ok' as const,
    rating: photo.rating,
    ratingDisabled: false,
    aspect: photoAspect(photo.width, photo.height)
  }))
})

function photoAspect(w?: number, h?: number): number {
  return w && h ? w / h : 3 / 2
}

/** 单元格实际使用的照片 id（LUT 浏览模式统一用底图） */
function cellPhotoId(item: Item): number | null {
  return preview.mode === 'lut' ? preview.basePhotoId : item.photoId
}

/** 单元格实际使用的 LUT（旁通 / 模式差异在这里处理，不进入 items 依赖） */
function cellLutId(item: Item): number | null {
  if (preview.bypassLut) return null
  return preview.mode === 'lut' ? item.lutId : preview.effectiveLutId
}

function cellActive(item: Item): boolean {
  return preview.mode === 'lut'
    ? preview.effectiveLutId === item.lutId
    : preview.basePhotoId === item.photoId
}

function cellSelected(item: Item): boolean {
  return (
    preview.mode === 'photo' &&
    item.photoId != null &&
    preview.selectedPhotoSet.has(item.photoId)
  )
}

/** 卡片上点星级：LUT 单条；照片在多选状态下批量评分 */
function onRate(item: Item, value: number): void {
  if (preview.mode === 'lut') {
    if (item.lutId != null && !item.ratingDisabled) {
      void library.setLutRating(item.lutId, value)
    }
    return
  }
  if (item.photoId == null) return
  const ids =
    preview.selectedPhotoIds.length > 0 && preview.selectedPhotoSet.has(item.photoId)
      ? preview.selectedPhotoIds
      : [item.photoId]
  void library.setPhotoRating(ids, value).then(() => preview.prunePhotoSelection())
}

/**
 * 相片浏览固定采用 Justified（群晖 Photos 风格）布局，不提供切换。
 * LUT 浏览模式所有单元是同一张照片，保持等宽网格。
 */
const useMasonry = computed(() => preview.mode === 'photo')

/* ------------------------------------------------------------------ */
/* 布局（数组 + 视口裁剪）                                              */
/* ------------------------------------------------------------------ */

const scrollRef = ref<HTMLDivElement | null>(null)
const viewportW = ref(0)
/** 布局用的宽度：窗口拖动时防抖，避免每一帧都重新计算上万个单元的位置 */
const layoutW = ref(0)
const viewportH = ref(0)
const scrollTop = ref(0)
let widthTimer: ReturnType<typeof setTimeout> | null = null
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
    if (layoutW.value === 0) {
      layoutW.value = viewportW.value
      return
    }
    if (layoutW.value !== viewportW.value) {
      if (widthTimer) clearTimeout(widthTimer)
      widthTimer = setTimeout(() => {
        widthTimer = null
        layoutW.value = viewportW.value
      }, 80)
    }
  })
}

function onScroll(): void {
  scheduleMeasure()
}

interface Layout {
  left: Float64Array
  top: Float64Array
  width: Float64Array
  height: Float64Array
  totalHeight: number
}

function emptyLayout(): Layout {
  return {
    left: new Float64Array(0),
    top: new Float64Array(0),
    width: new Float64Array(0),
    height: new Float64Array(0),
    totalHeight: 0
  }
}

const layout = computed<Layout>(() => {
  const list = items.value
  const n = list.length
  const avail = layoutW.value - 28 // 减去左右 padding
  if (avail <= 0 || n === 0) return emptyLayout()

  const left = new Float64Array(n)
  const top = new Float64Array(n)
  const width = new Float64Array(n)
  const height = new Float64Array(n)

  if (useMasonry.value) {
    // Justified：依次装行，行内按比例缩放后正好填满容器宽度。
    // 目标行高由密度的「实际列宽」换算，保证与 LUT 模式的单元宽度一致：
    // 同一张竖图在两种模式下宽度相同（高度 = 宽度 ÷ 照片比例）。
    const densityW = cellWidth.value
    const densityCols = Math.max(1, Math.floor((avail + GAP) / (densityW + GAP)))
    const densityCellW = (avail - GAP * (densityCols - 1)) / densityCols
    const aspect = Math.min(2, Math.max(0.5, cellAspect.value || 1.5))
    const targetH = Math.round(densityCellW / aspect)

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
    // 最后一行通常装不满：不再拉满宽度，否则照片会被放大得明显偏高
    // （例如只剩 1~3 张时，行高可能变成其它行的 1.5 倍以上）
    const lastRowPartial = row.length > 0
    if (row.length > 0) rows.push(row)

    let y = 0
    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri]
      const partial = lastRowPartial && ri === rows.length - 1
      const gapTotal = MASONRY_GAP * (r.length - 1)
      const sum = r.reduce((s, i) => s + i.aspect, 0)
      const thumbH = partial ? targetH : (avail - gapTotal) / sum
      let x = 0
      for (const item of r) {
        const w = item.aspect * thumbH
        const i = item.index
        left[i] = x
        top[i] = y
        width[i] = w
        height[i] = thumbH
        x += w + MASONRY_GAP
      }
      y += thumbH + CAPTION_H + MASONRY_GAP
    }
    return { left, top, width, height, totalHeight: Math.max(0, y - MASONRY_GAP) }
  }

  // 等宽网格：与 CSS grid auto-fill 的列数计算一致
  const cw = cellWidth.value
  const cols = Math.max(1, Math.floor((avail + GAP) / (cw + GAP)))
  const actualW = (avail - GAP * (cols - 1)) / cols
  const thumbH = actualW / cellAspect.value
  const stepY = thumbH + CAPTION_H + GAP
  for (let i = 0; i < n; i++) {
    const rowIdx = Math.floor(i / cols)
    left[i] = (i % cols) * (actualW + GAP)
    top[i] = rowIdx * stepY
    width[i] = actualW
    height[i] = thumbH
  }
  const rows = Math.ceil(n / cols)
  return { left, top, width, height, totalHeight: Math.max(0, rows * stepY - GAP) }
})

interface Cell {
  item: Item
  left: number
  top: number
  width: number
  height: number
}

/**
 * 只把视口附近（上下各一屏）的单元交给 Vue。
 * 二分定位第一个进入视野的项，滚动代价是 O(log n + 可见项)，不再随总量线性增长。
 */
const visible = computed<Cell[]>(() => {
  const L = layout.value
  const list = items.value
  const n = list.length
  if (n === 0) return []

  const topBound = scrollTop.value - OVERSCAN
  const bottomBound = scrollTop.value + viewportH.value + OVERSCAN

  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (L.top[mid] < topBound) lo = mid + 1
    else hi = mid
  }
  // 上一行可能很高、跨越了视口顶部，向前回退到不再相交为止
  let start = lo
  while (start > 0 && L.top[start - 1] + L.height[start - 1] + CAPTION_H >= topBound) start--

  const out: Cell[] = []
  for (let i = start; i < n; i++) {
    if (L.top[i] > bottomBound) break
    out.push({
      item: list[i],
      left: L.left[i],
      top: L.top[i],
      width: L.width[i],
      height: L.height[i]
    })
  }
  return out
})

let resizeObs: ResizeObserver | null = null

onMounted(() => {
  const el = scrollRef.value
  if (!el) return
  viewportW.value = el.clientWidth
  layoutW.value = el.clientWidth
  viewportH.value = el.clientHeight
  scrollTop.value = el.scrollTop
  resizeObs = new ResizeObserver(() => scheduleMeasure())
  resizeObs.observe(el)
})

onUnmounted(() => {
  resizeObs?.disconnect()
  if (measureFrame) cancelAnimationFrame(measureFrame)
  if (widthTimer) clearTimeout(widthTimer)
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
    const el = scrollRef.value
    const idx = preview.focusIndex
    const L = layout.value
    if (!el || idx < 0 || idx >= items.value.length) return
    const cellTop = L.top[idx]
    const cellBottom = cellTop + L.height[idx] + CAPTION_H
    if (cellTop < el.scrollTop) el.scrollTop = cellTop
    else if (cellBottom > el.scrollTop + el.clientHeight) el.scrollTop = cellBottom - el.clientHeight
    scheduleMeasure()
  }
)

const emptyText = computed(() => {
  if (preview.mode === 'lut') {
    if (library.luts.length === 0) return '还没有 LUT。请在左栏添加 LUT 目录。'
    if (preview.filteredLuts.length === 0) return '当前筛选下没有 LUT。'
    if (preview.basePhotoId == null) return '请在左栏照片树中选择一张照片作为底图。'
    return '暂无内容'
  }
  if (library.photos.length === 0) return '当前目录下没有照片。'
  if (preview.filteredPhotos.length === 0) return '当前评分筛选下没有照片。'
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

// 数据变化后补一次测量（例如从空列表切换到有数据），并夹取键盘焦点
watch(
  () => items.value.length,
  (total) => {
    if (preview.focusIndex >= total) {
      preview.setFocus(Math.max(0, total - 1), total)
    }
    void nextTick(() => scheduleMeasure())
  }
)
</script>

<template>
  <div ref="scrollRef" class="grid-wrap" @scroll.passive="onScroll">
    <div v-if="items.length === 0" class="empty">
      <div class="empty-title">{{ emptyText }}</div>
    </div>

    <!-- 等宽网格 / 瀑布流共用绝对定位容器：只渲染可视区附近的单元 -->
    <div v-else class="masonry" :style="{ height: layout.totalHeight + 'px' }">
      <div
        v-for="cell in visible"
        :key="cell.item.key"
        class="masonry-item"
        :style="{
          left: cell.left + 'px',
          top: cell.top + 'px',
          width: cell.width + 'px'
        }"
      >
        <GridCell
          :photo-id="cellPhotoId(cell.item)"
          :lut-id="cellLutId(cell.item)"
          :intensity="preview.intensity"
          :label="cell.item.label"
          :selected="cellSelected(cell.item)"
          :active="cellActive(cell.item)"
          :focused="preview.focusIndex === cell.item.index"
          :width="cell.width"
          :aspect="cell.item.aspect"
          :thumb-height="cell.height"
          :status="cell.item.status"
          :rating="cell.item.rating"
          :rating-disabled="cell.item.ratingDisabled"
          @rate="onRate(cell.item, $event)"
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
