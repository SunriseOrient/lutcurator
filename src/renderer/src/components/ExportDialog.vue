<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ExportFormat, ExportRange, OverwritePolicy } from '@shared/types'
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'
import { useSettingsStore } from '../stores/settings'
import { useTaskStore } from '../stores/task'
import CloseButton from './CloseButton.vue'

const props = defineProps<{ origin: 'title-bar' | 'compare-modal' }>()
const emit = defineEmits<{ close: [] }>()

const library = useLibraryStore()
const preview = usePreviewStore()
const settings = useSettingsStore()
const task = useTaskStore()

const outputDir = ref('')
const advanced = ref(false)
const busy = ref(false)
const errorMsg = ref('')

/** 弹窗发起：范围锁定当前照片，LUT 取弹窗查看中的；标题栏发起：四项可选，LUT 取生效 LUT */
const isFromModal = computed(() => props.origin === 'compare-modal')

const lutId = computed(() =>
  isFromModal.value ? preview.viewingLutId : preview.effectiveLutId
)

const range = ref<ExportRange>(isFromModal.value ? 'single' : 'byDir')

const rangeOptions = computed<Array<{ value: ExportRange; label: string; count: number }>>(() => {
  const dirCount = library.photos.length
  const selCount = preview.selectedPhotoIds.length
  if (isFromModal.value) {
    return [{ value: 'single', label: '当前这张照片', count: 1 }]
  }
  return [
    { value: 'single', label: '当前这张照片', count: preview.basePhotoId != null ? 1 : 0 },
    { value: 'byDir', label: '当前目录下的全部照片', count: dirCount },
    { value: 'byFilter', label: '当前筛选结果', count: preview.filteredPhotos.length },
    { value: 'manual', label: '手动选择的', count: selCount }
  ]
})

const targetCount = computed(
  () => rangeOptions.value.find((o) => o.value === range.value)?.count ?? 0
)

const fmt = ref<ExportFormat>(settings.data.exportDefaults.format)
const quality = ref(settings.data.exportDefaults.quality)
const nameTemplate = ref(settings.data.exportDefaults.nameTemplate)
const overwrite = ref<OverwritePolicy>(settings.data.exportDefaults.overwrite)
const keepExif = ref(settings.data.exportDefaults.keepExif)
const keepIcc = ref(settings.data.exportDefaults.keepIcc)

const lutName = computed(
  () => (isFromModal.value ? preview.viewingLut?.name : preview.effectiveLut?.name) ?? 'LUT'
)

const overwriteLabel = computed(
  () => ({ skip: '同名跳过', replace: '覆盖', increment: '自动编号' })[overwrite.value]
)

const sampleName = computed(() => {
  const orig = preview.basePhoto?.name.replace(/\.[^.]+$/, '') ?? 'DSC_0001'
  return (
    nameTemplate.value
      .replace(/\{原名\}/g, orig)
      .replace(/\{lut\}/g, sanitize(lutName.value))
      .replace(/\{n\}/g, '1') + '.jpg'
  )
})

async function pickDir(): Promise<void> {
  const res = await window.lutelier.exporter.pickDir()
  if (res.ok && res.data) outputDir.value = res.data
}

async function run(): Promise<void> {
  errorMsg.value = ''
  if (!outputDir.value) {
    errorMsg.value = '请选择输出位置'
    return
  }
  if (lutId.value == null) {
    errorMsg.value = '没有可用的 LUT'
    return
  }
  if (targetCount.value === 0) {
    errorMsg.value = '没有匹配的照片'
    return
  }

  const photoIds =
    range.value === 'single'
      ? [preview.basePhotoId ?? -1]
      : range.value === 'manual'
        ? preview.selectedPhotoIds
        : range.value === 'byFilter'
          ? preview.filteredPhotos.map((p) => p.id)
          : library.photos.map((p) => p.id)

  busy.value = true
  const res = await window.lutelier.exporter.run({
    lutId: lutId.value,
    range: range.value,
    photoIds,
    dirPath: library.currentDir || undefined,
    outputDir: outputDir.value,
    options: {
      format: fmt.value,
      quality: quality.value,
      nameTemplate: nameTemplate.value,
      overwrite: overwrite.value,
      keepExif: keepExif.value,
      keepIcc: keepIcc.value,
      intensity: preview.intensity
    }
  })
  busy.value = false

  if (!res.ok) {
    errorMsg.value = res.message
    return
  }
  task.toast('已加入导出队列', 'info')
  emit('close')
}

function sanitize(name: string): string {
  return name.replace(/[<>:"/\\|?*]/g, '_').replace(/\s+/g, '')
}
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <div class="dialog">
      <header class="head">
        <b>导出</b>
        <span class="spacer" />
        <span class="lut">{{ lutName }}</span>
        <CloseButton @close="emit('close')" />
      </header>

      <div class="body">
        <div class="frow">
          <span class="k">输出位置</span>
          <span class="v mono ellipsis">{{ outputDir || '未选择' }}</span>
          <button class="btn" @click="pickDir">选择文件夹</button>
        </div>

        <div class="frow top">
          <span class="k">范围</span>
          <span class="v col">
            <label
              v-for="opt in rangeOptions"
              :key="opt.value"
              class="radio"
              :class="{ on: range === opt.value, disabled: opt.count === 0 }"
            >
              <input
                type="radio"
                :value="opt.value"
                v-model="range"
                :disabled="opt.count === 0"
              />
              <span>{{ opt.label }}</span>
              <span class="count">（{{ opt.count }}）</span>
            </label>
          </span>
        </div>

        <div v-if="advanced" class="advanced">
          <div class="arow">
            <span class="k">格式</span>
            <select v-model="fmt">
              <option value="jpeg">JPEG</option>
              <option value="png">PNG</option>
              <option value="tiff">TIFF</option>
            </select>
          </div>
          <div class="arow" v-if="fmt === 'jpeg'">
            <span class="k">质量</span>
            <input class="range" type="range" min="10" max="100" v-model.number="quality" />
            <span class="mono val">{{ quality }}</span>
          </div>
          <div class="arow">
            <span class="k">命名模板</span>
            <input class="text mono" v-model="nameTemplate" />
          </div>
          <div class="arow hint">
            <span class="k" />
            <span class="sample">预览：{{ sampleName }}</span>
          </div>
          <div class="arow">
            <span class="k">覆盖策略</span>
            <select v-model="overwrite">
              <option value="skip">同名跳过</option>
              <option value="replace">覆盖</option>
              <option value="increment">自动编号</option>
            </select>
          </div>
          <label class="check">
            <input type="checkbox" v-model="keepExif" /> 保留 EXIF（含版权信息）
          </label>
          <label class="check">
            <input type="checkbox" v-model="keepIcc" /> 保留 ICC 配置
          </label>
        </div>

        <div class="summary">
          预计输出 <b>{{ targetCount }}</b> 个文件 · {{ fmt.toUpperCase() }}
          <template v-if="fmt === 'jpeg'"> · 质量 {{ quality }}</template>
          · {{ overwriteLabel }}
          <template v-if="keepExif"> · 保留 EXIF</template>
        </div>

        <div v-if="errorMsg" class="error">{{ errorMsg }}</div>
      </div>

      <footer class="foot">
        <button class="btn primary" :disabled="busy" @click="run">导出</button>
        <span class="spacer" />
        <button class="btn ghost" @click="advanced = !advanced">
          {{ advanced ? '收起高级设置' : '高级设置' }}
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 180;
}
.dialog {
  width: 560px;
  max-height: 86vh;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  overflow: hidden;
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
.head b {
  font-size: 13px;
}
.lut {
  font-size: 11.5px;
  color: var(--text-dim-2);
}
.spacer {
  flex: 1;
}
.body {
  padding: 14px;
  overflow-y: auto;
}
.frow {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px dashed var(--line-soft);
}
.frow.top {
  align-items: flex-start;
}
.k {
  width: 76px;
  flex: none;
  font-size: 11.5px;
  color: var(--text-dim-2);
}
.v {
  flex: 1;
  font-size: 12px;
  min-width: 0;
}
.v.col {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ellipsis {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.radio {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--text-dim);
  cursor: pointer;
}
.radio.on {
  color: var(--text);
  font-weight: 600;
}
.radio.disabled {
  opacity: 0.4;
  cursor: default;
}
.count {
  color: var(--text-dim-2);
  font-weight: 400;
}
.advanced {
  margin-top: 10px;
  border: 1px dashed var(--line);
  border-radius: 6px;
  padding: 10px 12px;
  background: var(--panel-2);
}
.arow {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-bottom: 8px;
}
.arow.hint {
  margin-top: -4px;
}
select,
.text {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 3px 8px;
  font-size: 12px;
  color: var(--text);
  outline: none;
}
.text {
  flex: 1;
}
.range {
  width: 140px;
  accent-color: var(--accent);
}
.val {
  font-size: 12px;
}
.sample {
  font-size: 11px;
  color: var(--text-dim-2);
  font-family: Consolas, monospace;
}
.check {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--text-dim);
  margin-bottom: 6px;
}
.summary {
  margin-top: 12px;
  padding: 9px 11px;
  background: var(--panel-2);
  border: 1px solid var(--line-soft);
  border-radius: 5px;
  font-size: 11.5px;
  color: var(--text-dim);
}
.summary b {
  color: var(--text);
}
.error {
  margin-top: 10px;
  color: var(--danger);
  font-size: 12px;
}
.foot {
  height: 52px;
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 14px;
  border-top: 1px solid var(--line);
  background: var(--panel-2);
}
</style>
