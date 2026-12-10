<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import {
  engineEpoch,
  ensurePhoto,
  ensureLut,
  gridRenderSize,
  paintToCanvas,
  schedulePaint
} from '../gl/engine'
import StarRating from './StarRating.vue'

const props = defineProps<{
  photoId: number | null
  lutId: number | null
  intensity: number
  label: string
  selected: boolean
  active: boolean
  focused?: boolean
  width: number
  /** 缩略图宽高比（宽 / 高），按真实照片比例传入，避免拉伸 */
  aspect: number
  /** 瀑布流布局下由父级计算好的缩略图高度；未提供时按 aspect 自适应 */
  thumbHeight?: number
  /** 状态点颜色：'ok' | 'warn' | 'error' */
  status?: 'ok' | 'warn' | 'error'
  /** 0–5 星 */
  rating: number
  /** 无效/缺失的 LUT：显示星级但禁止点击 */
  ratingDisabled?: boolean
  /** 网格纹理解码尺寸（由当前布局的最大单元尺寸推导） */
  textureSize: number
}>()

const emit = defineEmits<{ open: [event: MouseEvent]; rate: [value: number] }>()

const canvasRef = ref<HTMLCanvasElement | null>(null)
const loading = ref(true)
const failed = ref(false)
let disposed = false
/** 每次渲染递增；异步解码返回后发现序号已变说明已被新请求覆盖 */
let renderToken = 0
let intensityTimer: ReturnType<typeof setTimeout> | null = null

/** 失败重试次数：网络盘抖动、纹理上传偶发失败都靠它兜住 */
const MAX_RENDER_RETRIES = 2

async function render(attempt = 0): Promise<void> {
  const canvas = canvasRef.value
  if (!canvas || disposed) return

  // 每次重绘都要清掉错误态。LUT 浏览的单元是按 LUT id 做 key 的，
  // 切换目录/底图时组件不会重建；如果不清，一次偶发失败会让这一格
  // 永远停在「无法加载」，看上去就像整个网格都坏了。
  failed.value = false

  if (props.photoId == null) {
    loading.value = false
    return
  }

  const token = ++renderToken
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const w = Math.max(1, Math.round(props.width * dpr))
  const cssH = props.thumbHeight ?? props.width / props.aspect
  const h = Math.max(1, Math.round(cssH * dpr))

  // 照片与 LUT 并行准备：串行等待会在中途留下窗口，
  // 期间纹理可能被后续上传挤出 LRU 缓存，导致该单元永远画不出来
  const lutPromise = props.lutId != null ? ensureLut(props.lutId) : Promise.resolve(true)
  const [photoOk, lutOk] = await Promise.all([
    ensurePhoto(props.photoId, props.textureSize),
    lutPromise
  ])
  if (disposed || token !== renderToken) return
  if (!photoOk || !lutOk) {
    if (attempt < MAX_RENDER_RETRIES && !disposed && token === renderToken) {
      // 退避重试：常见原因是网络盘短暂不可达，或切换目录瞬间纹理键还没进 wanted 集合
      window.setTimeout(() => {
        if (!disposed && token === renderToken) void render(attempt + 1)
      }, 700 * (attempt + 1))
      return
    }
    failed.value = true
    loading.value = false
    return
  }

  // 绘制入队：每帧最多画几个，避免滚动时集中绘制导致掉帧
  const photoId = props.photoId
  const lutId = props.lutId
  const intensity = props.intensity
  const size = gridRenderSize(w, h)
  const sizeKey = `${size.width}x${size.height}`
  schedulePaint(
    sizeKey,
    () => {
      if (disposed || token !== renderToken) return
      const ok = paintToCanvas(canvas, {
        photoId,
        photoSize: props.textureSize,
        lutId,
        intensity,
        width: w,
        height: h
      })
      if (ok) loading.value = false
    },
    () => !disposed && token === renderToken
  )
}

onMounted(() => {
  void render()
})

onUnmounted(() => {
  disposed = true
  if (intensityTimer) clearTimeout(intensityTimer)
})

watch(
  () => [
    props.photoId,
    props.lutId,
    props.width,
    props.thumbHeight,
    props.textureSize,
    // 渲染器重建（上下文丢失）后需要重画这一格
    engineEpoch.value
  ],
  () => {
    loading.value = true
    void render()
  }
)

/**
 * 强度变化在对比弹窗里是连续拖动的：如果每格立刻重绘，
 * 背后上百个缩略图会被逐帧重画。这里做 150ms 防抖，拖动稳定后再更新。
 */
watch(
  () => props.intensity,
  () => {
    if (props.lutId == null) return
    if (intensityTimer) clearTimeout(intensityTimer)
    intensityTimer = setTimeout(() => {
      intensityTimer = null
      void render()
    }, 150)
  }
)
</script>

<template>
  <div
    class="cell"
    :class="{ selected, active, focused }"
    @click="emit('open', $event)"
  >
    <div
      class="thumb"
      :style="thumbHeight ? { height: thumbHeight + 'px' } : { aspectRatio: String(aspect) }"
    >
      <canvas ref="canvasRef" class="canvas" />
      <div v-if="loading" class="placeholder skeleton" />
      <div v-if="failed" class="failed">无法加载</div>
    </div>
    <div class="caption">
      <span class="dot" :class="status ?? 'ok'" />
      <span class="label">{{ label }}</span>
      <StarRating
        :model-value="rating"
        :disabled="ratingDisabled"
        @update:model-value="emit('rate', $event)"
      />
    </div>
  </div>
</template>

<style scoped>
.cell {
  border: 1.5px solid transparent;
  border-radius: 6px;
  overflow: hidden;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  cursor: pointer;
  transition: border-color 0.12s, transform 0.12s;
}
.cell:hover {
  border-color: var(--line);
}
.cell.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.cell.selected {
  border-color: var(--accent);
}
.cell.focused {
  box-shadow: 0 0 0 2px var(--text-dim-2);
}
.thumb {
  position: relative;
  background: #0d0d10;
  overflow: hidden;
  flex: none;
}
.canvas {
  width: 100%;
  height: 100%;
  display: block;
}
.placeholder {
  position: absolute;
  inset: 0;
}
.failed {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: var(--text-dim-2);
  background: var(--panel-2);
}
.caption {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 1px 7px;
  font-size: 11.5px;
  color: var(--text-dim);
  min-width: 0;
  flex: none;
  height: 26px;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
  background: var(--text-dim-2);
}
.dot.ok {
  background: var(--ok);
}
.dot.warn {
  background: #e0a83c;
}
.dot.error {
  background: var(--danger);
}
.label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}
.cell.active .label {
  color: var(--text);
}
</style>
