<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'
import { useSettingsStore } from '../stores/settings'
import { ensurePhoto, ensureLut, paintToCanvas } from '../gl/engine'
import CloseButton from './CloseButton.vue'
import StarRating from './StarRating.vue'

const emit = defineEmits<{ export: [] }>()

const library = useLibraryStore()
const preview = usePreviewStore()
const settings = useSettingsStore()

const lut = computed(() => preview.viewingLut)
const photo = computed(() => preview.basePhoto)

const canvasRef = ref<HTMLCanvasElement | null>(null)
const stageRef = ref<HTMLDivElement | null>(null)
const boxRef = ref<HTMLDivElement | null>(null)
const loading = ref(true)
const errorMsg = ref('')
const newTag = ref('')
const showTagInput = ref(false)

let disposed = false
let resizeObs: ResizeObserver | null = null

const currentRating = computed(() =>
  preview.mode === 'lut' ? (lut.value?.rating ?? 0) : (photo.value?.rating ?? 0)
)
const ratingDisabled = computed(() => preview.mode === 'lut' && lut.value?.status !== 'valid')

function onRate(value: number): void {
  if (preview.mode === 'lut') {
    if (lut.value && !ratingDisabled.value) void library.setLutRating(lut.value.id, value)
    return
  }
  if (photo.value) {
    void library.setPhotoRating([photo.value.id], value).then(() => preview.prunePhotoSelection())
  }
}

const tagsOfLut = computed(() => {
  const ids = lut.value?.tagIds ?? []
  return library.tags.filter((t) => ids.includes(t.id))
})
const availableTags = computed(() => {
  const ids = lut.value?.tagIds ?? []
  return library.tags.filter((t) => !ids.includes(t.id))
})

/** 底图分辨率；元数据没读到尺寸时显示占位符 */
const resolutionText = computed(() => {
  const p = photo.value
  if (!p?.width || !p?.height) return '—'
  const mp = (p.width * p.height) / 1e6
  return `${p.width} × ${p.height}（${mp >= 10 ? mp.toFixed(1) : mp.toFixed(2)} MP）`
})

const domainRange = computed(() => {
  const l = lut.value
  if (!l) return ''
  const fmtCh = (min: number, max: number): string => `${trim(min)} → ${trim(max)}`
  return l.domainMin.map((mn, i) => fmtCh(mn, l.domainMax[i])).join(' / ')
})

function trim(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(3)
}

const boxW = ref(1)
const boxH = ref(1)

/** 在舞台内按照片真实比例做 contain 布局，避免拉伸；分割线也随之对齐照片边界 */
function layoutBox(): void {
  const stage = stageRef.value
  const p = photo.value
  if (!stage) return
  const rect = stage.getBoundingClientRect()
  const stageAspect = rect.width / Math.max(1, rect.height)
  const photoAspect = p && p.width && p.height ? p.width / p.height : 3 / 2

  if (photoAspect > stageAspect) {
    boxW.value = rect.width
    boxH.value = rect.width / photoAspect
  } else {
    boxH.value = rect.height
    boxW.value = rect.height * photoAspect
  }
}

function canvasSize(): { w: number; h: number } {
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  return {
    w: Math.max(1, Math.round(boxW.value * dpr)),
    h: Math.max(1, Math.round(boxH.value * dpr))
  }
}

function draw(): boolean {
  const canvas = canvasRef.value
  if (!canvas || !photo.value || !lut.value) return false
  const { w, h } = canvasSize()
  return paintToCanvas(canvas, {
    photoId: photo.value.id,
    photoSize: settings.modalTextureSize,
    lutId: preview.bypassLut ? null : lut.value.id,
    intensity: preview.intensity,
    split: preview.split,
    width: w,
    height: h,
    bucket: 'modal'
  })
}

/** 拖动分割线 / 强度滑杆时每个指针事件都重绘一次太重，合并到每帧一次 */
let drawFrame = 0
function scheduleDraw(): void {
  if (drawFrame) return
  drawFrame = requestAnimationFrame(() => {
    drawFrame = 0
    draw()
  })
}

/**
 * 预取上一张 / 下一张：弹窗里用方向键翻页时，相邻项已在大图尺寸上解码完成，
 * 切换几乎无等待。
 */
function prefetchNeighbors(): void {
  const idx = preview.viewingIndex()
  if (idx < 0) return
  if (preview.mode === 'photo') {
    const list = preview.filteredPhotos
    for (const d of [1, -1]) {
      const p = list[idx + d]
      if (p) void ensurePhoto(p.id, settings.modalTextureSize, 'modal')
    }
  } else {
    const list = preview.filteredLuts
    for (const d of [1, -1]) {
      const l = list[idx + d]
      if (l && l.status === 'valid') void ensureLut(l.id)
    }
  }
}

async function loadAndDraw(): Promise<void> {
  if (!photo.value || !lut.value) return
  loading.value = true
  errorMsg.value = ''
  layoutBox()
  try {
    const photoOk = await ensurePhoto(photo.value.id, settings.modalTextureSize, 'modal')
    if (!photoOk) throw new Error('无法加载照片')
    const lutOk = await ensureLut(lut.value.id)
    if (!lutOk) throw new Error('无法加载 LUT')
    if (disposed) return
    await nextTick()
    draw()
    loading.value = false
    prefetchNeighbors()
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
    loading.value = false
  }
}

/* 分割线拖动 */
const dragging = ref(false)

function onPointerDown(e: PointerEvent): void {
  dragging.value = true
  ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  updateSplit(e)
}
function onPointerMove(e: PointerEvent): void {
  if (dragging.value) updateSplit(e)
}
function onPointerUp(): void {
  dragging.value = false
}
function updateSplit(e: PointerEvent): void {
  const box = boxRef.value
  if (!box) return
  const rect = box.getBoundingClientRect()
  preview.setSplit((e.clientX - rect.left) / rect.width)
  scheduleDraw()
}

function onIntensity(v: number): void {
  void preview.setIntensity(v)
}

async function toggleTag(tagId: number): Promise<void> {
  if (!lut.value) return
  const next = lut.value.tagIds.includes(tagId)
    ? lut.value.tagIds.filter((t) => t !== tagId)
    : [...lut.value.tagIds, tagId]
  await library.setLutTags(lut.value.id, next)
}

async function addTag(): Promise<void> {
  const name = newTag.value.trim()
  newTag.value = ''
  showTagInput.value = false
  if (!name || !lut.value) return
  const tag = await library.createTag(name)
  if (tag) await toggleTag(tag.id)
}

function fmtPct(v: number): string {
  return `${Math.round(v * 100)}%`
}

const positionText = computed(() => {
  const i = preview.viewingIndex()
  const total = preview.viewingTotal()
  return i >= 0 ? `${i + 1} / ${total}` : ''
})

onMounted(async () => {
  await nextTick()
  await loadAndDraw()
  if (stageRef.value) {
    resizeObs = new ResizeObserver(() => {
      layoutBox()
      scheduleDraw()
    })
    resizeObs.observe(stageRef.value)
  }
  window.addEventListener('keydown', onKey)
})

onUnmounted(() => {
  disposed = true
  resizeObs?.disconnect()
  if (drawFrame) cancelAnimationFrame(drawFrame)
  window.removeEventListener('keydown', onKey)
})

function onKey(e: KeyboardEvent): void {
  const tag = (e.target as HTMLElement)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA') return
  if (e.key === '[') onIntensity(Math.max(0, preview.intensity - 0.05))
  if (e.key === ']') onIntensity(Math.min(1, preview.intensity + 0.05))
  if (e.key === 'ArrowLeft') {
    e.preventDefault()
    preview.stepViewing(-1)
  }
  if (e.key === 'ArrowRight') {
    e.preventDefault()
    preview.stepViewing(1)
  }
}

watch(
  () => [preview.viewingLutId, preview.basePhotoId, settings.modalTextureSize],
  async () => {
    await nextTick()
    await loadAndDraw()
  }
)

// 强度变化（滑杆或快捷键）统一由这里触发重绘
watch(
  () => [preview.intensity, preview.bypassLut],
  () => scheduleDraw()
)
</script>

<template>
  <div
    class="overlay"
    :class="{ 'below-titlebar': preview.compareMaximized }"
    @click.self="preview.closeCompare()"
  >
    <div class="modal" :class="{ maximized: preview.compareMaximized }">
      <header class="head">
        <span class="title">{{ lut?.name ?? '对比' }}</span>
        <span v-if="lut" class="meta-inline mono">{{ lut.size }}³ · {{ lut.format }}</span>
        <span class="spacer" />
        <button
          class="icon-act"
          :title="preview.compareMaximized ? '还原窗口' : '最大化'"
          @click="preview.setCompareMaximized(!preview.compareMaximized)"
        >
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
            <path
              v-if="!preview.compareMaximized"
              d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path
              v-else
              d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <CloseButton @close="preview.closeCompare()" />
      </header>

      <div class="body">
        <div
          ref="stageRef"
          class="stage"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
        >
          <div
            ref="boxRef"
            class="photo-box"
            :style="{ width: boxW + 'px', height: boxH + 'px' }"
          >
            <canvas ref="canvasRef" class="canvas" />
            <div class="split-line" :style="{ left: preview.split * 100 + '%' }">
              <div class="handle" />
            </div>
            <div class="tag-label left">原图</div>
            <div class="tag-label right">LUT 效果</div>
          </div>
          <div v-if="loading && !errorMsg" class="loading skeleton" />
          <div v-if="errorMsg" class="error">{{ errorMsg }}</div>
        </div>

        <aside v-if="!preview.compareMaximized" class="info">
          <div class="field">
            <div class="k">照片</div>
            <div class="v">{{ photo?.name ?? '—' }}</div>
          </div>
          <div class="field">
            <div class="k">分辨率</div>
            <div class="v mono">{{ resolutionText }}</div>
          </div>
          <div class="field">
            <div class="k">强度</div>
            <div class="row">
              <span class="v">{{ fmtPct(preview.intensity) }}</span>
              <input
                class="slider"
                type="range"
                min="0"
                max="100"
                :value="Math.round(preview.intensity * 100)"
                @input="onIntensity(Number(($event.target as HTMLInputElement).value) / 100)"
              />
            </div>
          </div>
          <div class="field">
            <div class="k">评分</div>
            <StarRating
              :model-value="currentRating"
              :disabled="ratingDisabled"
              :size="15"
              @update:model-value="onRate"
            />
          </div>

          <div class="field">
            <div class="k">网格尺寸</div>
            <div class="v">{{ lut ? `${lut.size} × ${lut.size} × ${lut.size}` : '—' }}</div>
          </div>
          <div class="field">
            <div class="k">格式 / 定义域</div>
            <div class="v">
              {{ lut ? `.${lut.format} · ${domainRange}` : '—' }}
            </div>
          </div>
          <div class="field">
            <div class="k">文件</div>
            <div class="v mono ellipsis" :title="lut?.path">{{ lut?.fileName ?? '—' }}</div>
          </div>

          <div class="field">
            <div class="k">标签</div>
            <div class="chips">
              <button
                v-for="tag in tagsOfLut"
                :key="tag.id"
                class="chip on"
                @click="toggleTag(tag.id)"
              >
                {{ tag.name }} ×
              </button>
              <button
                v-for="tag in availableTags"
                :key="tag.id"
                class="chip"
                @click="toggleTag(tag.id)"
              >
                {{ tag.name }}
              </button>
              <button v-if="!showTagInput" class="chip add" @click="showTagInput = true">
                添加
              </button>
              <input
                v-else
                v-model="newTag"
                class="tag-input"
                placeholder="标签名"
                @keydown.enter="addTag"
                @keydown.esc="showTagInput = false"
              />
            </div>
          </div>

          <div v-if="lut?.status === 'invalid'" class="warn-box">解析失败：{{ lut.error }}</div>
        </aside>
      </div>

      <footer class="foot">
        <button class="btn primary" @click="emit('export')">导出</button>
        <span class="spacer" />
        <div class="nav">
          <span class="pos">{{ positionText }}</span>
          <button
            class="btn"
            :disabled="!preview.canStep(-1)"
            @click="preview.stepViewing(-1)"
          >
            ‹ 上一张
          </button>
          <button
            class="btn"
            :disabled="!preview.canStep(1)"
            @click="preview.stepViewing(1)"
          >
            下一张 ›
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 150;
  backdrop-filter: blur(2px);
}
/*
 * 最大化时让出主窗体标题栏：右上角是系统绘制的窗口按钮组，
 * 永远悬浮在最上层，弹窗顶到最上与它重叠会挡住按钮。
 */
.overlay.below-titlebar {
  top: var(--titlebar-height);
}
.modal {
  width: min(1080px, 92vw);
  height: min(720px, 88vh);
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
/* 最大化限制在主窗体（视口）内，铺满标题栏以下的区域，并隐藏右侧信息栏 */
.modal.maximized {
  width: 100vw;
  height: 100%;
  border: none;
  border-radius: 0;
}
.icon-act {
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-dim);
  transition: color 0.12s, background 0.12s;
}
.icon-act:hover {
  background: var(--panel-3);
  color: var(--text);
}
.head {
  height: 42px;
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 14px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-2);
}
.title {
  font-weight: 600;
  font-size: 13px;
}
.meta-inline {
  font-size: 11px;
  color: var(--text-dim-2);
}
.spacer {
  flex: 1;
}
.body {
  flex: 1;
  display: flex;
  min-height: 0;
}
.stage {
  flex: 1;
  position: relative;
  background: #0b0b0e;
  overflow: hidden;
  cursor: ew-resize;
  min-width: 0;
  touch-action: none;
  display: flex;
  align-items: center;
  justify-content: center;
}
.photo-box {
  position: relative;
  flex: none;
  overflow: hidden;
}
.canvas {
  width: 100%;
  height: 100%;
  display: block;
}
.loading {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.error {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--danger);
  font-size: 12px;
  padding: 20px;
  text-align: center;
}
.split-line {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: rgba(255, 255, 255, 0.85);
  pointer-events: none;
}
.handle {
  position: absolute;
  top: 50%;
  left: -6px;
  margin-top: -11px;
  width: 13px;
  height: 22px;
  border-radius: 6px;
  background: #fff;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.5);
}
.tag-label {
  position: absolute;
  top: 10px;
  font-size: 10.5px;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  padding: 2px 8px;
  border-radius: 3px;
  pointer-events: none;
}
.tag-label.left {
  left: 10px;
}
.tag-label.right {
  right: 10px;
}
.info {
  width: 250px;
  flex: none;
  border-left: 1px solid var(--line);
  padding: 14px;
  overflow-y: auto;
  background: var(--panel-2);
}
.field {
  margin-bottom: 13px;
}
.field .k {
  font-size: 10.5px;
  color: var(--text-dim-2);
  margin-bottom: 4px;
}
.field .v {
  font-size: 12px;
  color: var(--text);
}
.row {
  display: flex;
  align-items: center;
  gap: 9px;
}
.slider {
  flex: 1;
  accent-color: var(--accent);
}
.ellipsis {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.tag-input {
  width: 90px;
  background: var(--panel);
  border: 1px solid var(--accent);
  border-radius: 4px;
  padding: 1px 6px;
  font-size: 11px;
  outline: none;
}
.warn-box {
  margin-top: 8px;
  padding: 8px;
  border: 1px solid var(--danger);
  border-radius: 5px;
  color: var(--danger);
  font-size: 11px;
  line-height: 1.5;
  word-break: break-all;
}
.foot {
  height: 50px;
  flex: none;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 14px;
  border-top: 1px solid var(--line);
  background: var(--panel-2);
}
.hint {
  font-size: 11px;
  color: var(--text-dim-2);
}
.foot .spacer {
  flex: 1;
}
.nav {
  display: flex;
  align-items: center;
  gap: 8px;
}
.pos {
  font-size: 11px;
  color: var(--text-dim-2);
  font-variant-numeric: tabular-nums;
  min-width: 52px;
  text-align: right;
}
</style>
