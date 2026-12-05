<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { ensurePhoto, ensureLut, paintToCanvas, GRID_TEXTURE_SIZE } from '../gl/engine'

const props = defineProps<{
  photoId: number | null
  lutId: number | null
  intensity: number
  label: string
  sublabel?: string
  selected: boolean
  active: boolean
  focused?: boolean
  width: number
  /** 缩略图宽高比（宽 / 高），按真实照片比例传入，避免拉伸 */
  aspect: number
  /** 状态点颜色：'ok' | 'warn' | 'error' */
  status?: 'ok' | 'warn' | 'error'
}>()

const emit = defineEmits<{ open: [event: MouseEvent] }>()

const canvasRef = ref<HTMLCanvasElement | null>(null)
const loading = ref(true)
const failed = ref(false)
let disposed = false

async function render(): Promise<void> {
  const canvas = canvasRef.value
  if (!canvas || disposed) return
  if (props.photoId == null) {
    loading.value = false
    return
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const w = Math.max(1, Math.round(props.width * dpr))
  const h = Math.max(1, Math.round((props.width / props.aspect) * dpr))

  const photoOk = await ensurePhoto(props.photoId, GRID_TEXTURE_SIZE)
  if (!photoOk) {
    failed.value = true
    loading.value = false
    return
  }
  if (props.lutId != null) {
    const lutOk = await ensureLut(props.lutId)
    if (!lutOk) {
      failed.value = true
      loading.value = false
      return
    }
  }
  if (disposed) return

  const ok = paintToCanvas(canvas, {
    photoId: props.photoId,
    photoSize: GRID_TEXTURE_SIZE,
    lutId: props.lutId,
    intensity: props.intensity,
    width: w,
    height: h
  })
  if (ok) loading.value = false
}

onMounted(() => {
  void render()
})

onUnmounted(() => {
  disposed = true
})

watch(
  () => [props.photoId, props.lutId, props.intensity, props.width],
  () => {
    loading.value = true
    void render()
  }
)
</script>

<template>
  <div
    class="cell"
    :class="{ selected, active, focused }"
    @click="emit('open', $event)"
  >
    <div class="thumb" :style="{ aspectRatio: String(aspect) }">
      <canvas ref="canvasRef" class="canvas" />
      <div v-if="loading" class="placeholder skeleton" />
      <div v-if="failed" class="failed">无法加载</div>
    </div>
    <div class="caption">
      <span class="dot" :class="status ?? 'ok'" />
      <span class="label">{{ label }}</span>
      <span v-if="sublabel" class="sublabel">{{ sublabel }}</span>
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
.sublabel {
  font-size: 10px;
  color: var(--text-dim-2);
  flex: none;
}
</style>
