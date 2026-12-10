<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'
import { useSettingsStore } from '../stores/settings'
import { useTaskStore } from '../stores/task'
import { clearWantedGrid, photoKey, setWantedGrid, warmView } from '../gl/engine'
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
 * 密度档位统一按「单元宽度」定义（需求 FR-BROWSE.14）。
 *
 * 两种模式共用同一套 Justified 布局后，实际卡片尺寸会比这个名义值小一档
 * （竖图占多数时尤其明显），原来「标准 268」渲染出来只有 ~184px。
 * 这里整体上调一档：标准对准原来的「大」，大再往上留出空间。
 */
const cellWidth = computed(
  () => ({ small: 268, medium: 368, large: 500 })[settings.thumbDensity]
)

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
 * 两种浏览模式共用同一套 Justified（群晖 Photos 风格）布局，不提供切换。
 * LUT 浏览模式下所有单元是同一张照片、比例相同，算出来天然是等宽网格；
 * 因为走的是同一段代码，同一密度档位下两种模式的卡片尺寸必然一致。
 */
const REFERENCE_MAX_ASPECT = 2
const REFERENCE_MIN_ASPECT = 0.5

/* ------------------------------------------------------------------ */
/* 布局（数组 + 视口裁剪）                                              */
/* ------------------------------------------------------------------ */

const scrollRef = ref<HTMLDivElement | null>(null)
/** 布局用的宽度：窗口拖动时防抖，避免每一帧都重新计算上万个单元的位置 */
const layoutW = ref(0)
/**
 * 当前渲染的索引区间（左闭右开）。
 * 滚动时只在跨过条目边界、区间真正变化时才更新，范围内滚动不触发任何 Vue 渲染。
 */
const rangeStart = ref(0)
const rangeEnd = ref(0)
/** 滚动期间暂停骨架 shimmer，避免几十个渐变背景持续重绘 */
const scrolling = ref(false)
let widthTimer: ReturnType<typeof setTimeout> | null = null
let measureFrame = 0
let scrollIdleTimer: ReturnType<typeof setTimeout> | null = null

function scheduleMeasure(): void {
  if (measureFrame) return
  measureFrame = requestAnimationFrame(() => {
    measureFrame = 0
    const el = scrollRef.value
    if (!el) return
    const width = el.clientWidth
    if (layoutW.value === 0) {
      layoutW.value = width
    } else if (layoutW.value !== width) {
      if (widthTimer) clearTimeout(widthTimer)
      widthTimer = setTimeout(() => {
        widthTimer = null
        layoutW.value = width
      }, 80)
    }
    updateRange()
  })
}

function computeRange(
  scrollTop: number,
  viewportHeight: number,
  L: Layout,
  n: number
): [number, number] {
  if (n === 0) return [0, 0]
  const topBound = scrollTop - OVERSCAN
  const bottomBound = scrollTop + viewportHeight + OVERSCAN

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

  let end = start
  while (end < n && L.top[end] <= bottomBound) end++
  return [start, end]
}

function updateRange(): void {
  const el = scrollRef.value
  if (!el) return
  const [start, end] = computeRange(el.scrollTop, el.clientHeight, layout.value, items.value.length)
  if (start !== rangeStart.value) rangeStart.value = start
  if (end !== rangeEnd.value) rangeEnd.value = end
}

function onScroll(): void {
  scrolling.value = true
  if (scrollIdleTimer) clearTimeout(scrollIdleTimer)
  scrollIdleTimer = setTimeout(() => {
    scrollIdleTimer = null
    scrolling.value = false
  }, 140)
  scheduleMeasure()
}

interface Layout {
  left: Float64Array
  top: Float64Array
  width: Float64Array
  height: Float64Array
  totalHeight: number
}

function clampAspect(a: number): number {
  if (!Number.isFinite(a) || a <= 0) return 3 / 2
  return Math.min(REFERENCE_MAX_ASPECT, Math.max(REFERENCE_MIN_ASPECT, a))
}

/**
 * 一组比例的均值。先逐个夹到合理区间，避免全景 / 超长竖图把整体带偏。
 * 只用来定「目标行高」，不影响每张卡片各自的比例。
 */
function meanOf(aspects: number[]): number {
  if (aspects.length === 0) return 3 / 2
  let sum = 0
  for (const a of aspects) sum += clampAspect(a)
  return sum / aspects.length
}

/**
 * 目标行高用的参考比例，**两种浏览模式共用**（否则同一张照片在两种模式下大小不同）：
 * 1. 当前照片目录的平均比例——LUT 与相片浏览看到的是同一批照片，值必然相同；
 * 2. 目录里没有照片时退回底图比例；
 * 3. 再不行按 3:2。
 */
const referenceAspect = computed(() => {
  const photos = library.photos
  if (photos.length > 0) {
    return meanOf(photos.map((p) => photoAspect(p.width, p.height)))
  }
  const base = preview.basePhoto
  return base ? clampAspect(photoAspect(base.width, base.height)) : 3 / 2
})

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

  // Justified：依次装行，行内按各自比例缩放后正好填满容器宽度。
  //
  // 两种浏览模式都走这里：LUT 浏览模式下所有单元比例相同，装行结果天然是等宽网格，
  // 于是同一密度档位下两种模式的卡片尺寸一致。
  const densityW = cellWidth.value
  const densityCols = Math.max(1, Math.floor((avail + GAP) / (densityW + GAP)))
  const densityCellW = (avail - GAP * (densityCols - 1)) / densityCols
  // 目标行高由**当前照片目录的平均比例**换算，两种模式共用同一个值：
  // LUT 浏览只有底图一个比例、相片浏览是混合比例，若各算各的，同一张竖图
  // 在两种模式下会差出一半（实测 247px vs 172px）。行高对齐后，
  // 同一张照片的宽度 = 比例 × 行高，两边才一致。
  const aspect = referenceAspect.value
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
})

/**
 * 网格纹理尺寸：按当前布局中最大单元推导，并受预览质量上限约束。
 * 布局不变时保持稳定（不随滚动变化），避免滚动过程中反复重传纹理。
 */
const viewTextureSize = computed(() => {
  const L = layout.value
  let maxDim = 0
  for (let i = 0; i < L.width.length; i++) {
    if (L.width[i] > maxDim) maxDim = L.width[i]
    if (L.height[i] > maxDim) maxDim = L.height[i]
  }
  if (maxDim <= 0) maxDim = cellWidth.value
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const needed = Math.ceil((maxDim * dpr) / 64) * 64
  return Math.max(256, Math.min(settings.gridTextureSize, needed))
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
 * 区间由 scroll 事件在 rAF 中推进，只有 start/end 真的变化时才触发重渲染。
 */
const visible = computed<Cell[]>(() => {
  const L = layout.value
  const list = items.value
  const start = Math.min(rangeStart.value, list.length)
  const end = Math.min(rangeEnd.value, list.length)
  const out: Cell[] = []
  for (let i = start; i < end; i++) {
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

// 数据或布局变化后重新计算可见区间；滚动本身不经过这里
watch([layout, items], () => updateRange())

/**
 * 当前可见单元所需的照片纹理键。同步更新（flush: sync），
 * 保证子单元格开始加载前 engine 已经知道哪些照片仍然需要。
 */
function updateWanted(): void {
  const keys: string[] = []
  const size = viewTextureSize.value
  if (preview.mode === 'lut') {
    if (preview.basePhotoId != null) keys.push(photoKey(preview.basePhotoId, size))
  } else {
    for (const { item } of visible.value) {
      if (item.photoId != null) keys.push(photoKey(item.photoId, size))
    }
  }
  setWantedGrid(keys)
}

watch(
  () => [visible.value, viewTextureSize.value, preview.mode, preview.basePhotoId],
  updateWanted,
  { immediate: true, flush: 'sync' }
)

/**
 * 目录切换后底图可能失效（还指向上一个目录的照片）：
 * 布局会按兜底比例排格子、实际却渲染那张旧照片，出现黑边；对比弹窗也找不到底图。
 * 这里在照片列表变化时把底图校准到当前目录里的有效照片。
 */
watch(
  () => library.photos,
  () => preview.syncBasePhoto(),
  { immediate: true, flush: 'sync' }
)

let resizeObs: ResizeObserver | null = null

onMounted(() => {
  const el = scrollRef.value
  if (!el) return
  layoutW.value = el.clientWidth
  updateRange()
  resizeObs = new ResizeObserver(() => scheduleMeasure())
  resizeObs.observe(el)
})

onUnmounted(() => {
  resizeObs?.disconnect()
  if (measureFrame) cancelAnimationFrame(measureFrame)
  if (widthTimer) clearTimeout(widthTimer)
  if (scrollIdleTimer) clearTimeout(scrollIdleTimer)
  if (warmTimer) clearTimeout(warmTimer)
  clearWantedGrid()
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
    viewTextureSize.value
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
      void warmView(photoIds, lutIds, viewTextureSize.value, (p) => {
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
  <div
    ref="scrollRef"
    class="grid-wrap"
    :class="{ 'is-scrolling': scrolling }"
    @scroll.passive="onScroll"
  >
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
          :texture-size="viewTextureSize"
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
  /* 单格的布局/绘制问题不要波及整层 */
  contain: layout paint;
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
