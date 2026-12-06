<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AppSettings, ExportFormat, OverwritePolicy } from '@shared/types'
import { useLibraryStore } from '../stores/library'
import { useSettingsStore } from '../stores/settings'
import { useTaskStore } from '../stores/task'
import CloseButton from './CloseButton.vue'

const emit = defineEmits<{ close: [] }>()

const library = useLibraryStore()
const settings = useSettingsStore()
const task = useTaskStore()

const renameId = ref<number | null>(null)
const renameText = ref('')

const photoRoots = computed(() => library.roots.filter((r) => r.kind === 'photo'))
const lutRoots = computed(() => library.roots.filter((r) => r.kind === 'lut'))

async function setTheme(theme: 'dark' | 'light'): Promise<void> {
  await settings.patch({ theme })
}

async function setDensity(d: 'small' | 'medium' | 'large'): Promise<void> {
  await settings.patch({ thumbDensity: d })
}

async function setPreviewQuality(q: AppSettings['previewQuality']): Promise<void> {
  await settings.patch({ previewQuality: q })
}

async function patchExport(partial: Parameters<typeof settings.patchExport>[0]): Promise<void> {
  await settings.patchExport(partial)
}

async function addRoot(kind: 'photo' | 'lut'): Promise<void> {
  const res = await window.lutelier.dir.pick(kind)
  if (!res.ok) {
    task.toast(res.message, 'error')
    return
  }
  if (res.data.length === 0) return
  try {
    const added = await library.addRoot(res.data, kind)
    if (kind === 'photo') await library.buildPhotoTree()
    // 新目录必须扫描后才会有照片 / LUT 进入库，否则列表始终为空
    await library.scanRoots(added.map((r) => r.id))
  } catch (e) {
    task.toast(e instanceof Error ? e.message : String(e), 'error')
  }
}

async function removeRoot(id: number, kind: 'photo' | 'lut'): Promise<void> {
  await library.removeRoot(id)
  if (kind === 'photo') await library.buildPhotoTree()
}

function startRename(id: number, name: string): void {
  renameId.value = id
  renameText.value = name
}

async function commitRename(): Promise<void> {
  if (renameId.value == null) return
  const id = renameId.value
  const name = renameText.value.trim()
  renameId.value = null
  // 留空表示放弃本次重命名，保留原名
  if (name) await library.renameTag(id, name)
}

async function removeTag(id: number): Promise<void> {
  await library.removeTag(id)
}
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <div class="dialog">
      <header class="head">
        <b>首选项</b>
        <span class="spacer" />
        <CloseButton @close="emit('close')" />
      </header>

      <div class="body">
        <section>
          <div class="sec-head"><h4>外观</h4></div>
          <div class="row">
            <span class="k">主题</span>
            <div class="seg">
              <button :class="{ on: settings.data.theme === 'dark' }" @click="setTheme('dark')">
                暗色
              </button>
              <button :class="{ on: settings.data.theme === 'light' }" @click="setTheme('light')">
                亮色
              </button>
            </div>
          </div>
          <div class="row">
            <span class="k">缩略图密度</span>
            <div class="seg">
              <button
                v-for="d in (['small', 'medium', 'large'] as const)"
                :key="d"
                :class="{ on: settings.data.thumbDensity === d }"
                @click="setDensity(d)"
              >
                {{ { small: '小', medium: '标准', large: '大' }[d] }}
              </button>
            </div>
          </div>
          <div class="row">
            <span class="k">预览图质量</span>
            <div class="seg">
              <button
                v-for="q in (['fine', 'balanced', 'eco'] as const)"
                :key="q"
                :class="{ on: settings.data.previewQuality === q }"
                @click="setPreviewQuality(q)"
              >
                {{ { fine: '精细', balanced: '均衡', eco: '节约' }[q] }}
              </button>
            </div>
          </div>
          <div class="row note">
            <span class="k" />
            <span class="hint">精细更清晰、占用显存更多；节约适合大图库或低配机器。</span>
          </div>
        </section>

        <section>
          <div class="sec-head">
            <h4>照片目录</h4>
            <button class="add-icon" title="添加照片目录" @click="addRoot('photo')">
              <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                <path
                  d="M12 5v14M5 12h14"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                />
              </svg>
            </button>
          </div>
          <div v-for="r in photoRoots" :key="r.id" class="root-row">
            <span class="path mono" :title="r.path">{{ r.path }}</span>
            <button class="mini" @click="removeRoot(r.id, 'photo')">移除</button>
          </div>
          <div v-if="photoRoots.length === 0" class="hint">尚未添加</div>
        </section>

        <section>
          <div class="sec-head">
            <h4>LUT 目录</h4>
            <button class="add-icon" title="添加 LUT 目录" @click="addRoot('lut')">
              <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                <path
                  d="M12 5v14M5 12h14"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                />
              </svg>
            </button>
          </div>
          <div v-for="r in lutRoots" :key="r.id" class="root-row">
            <span class="path mono" :title="r.path">{{ r.path }}</span>
            <button class="mini" @click="removeRoot(r.id, 'lut')">移除</button>
          </div>
          <div v-if="lutRoots.length === 0" class="hint">尚未添加</div>
        </section>

        <section>
          <div class="sec-head"><h4>标签管理</h4></div>
          <div v-for="tag in library.tags" :key="tag.id" class="root-row">
            <input
              v-if="renameId === tag.id"
              v-model="renameText"
              class="inline-input"
              @keydown.enter="commitRename"
              @keydown.esc="renameId = null"
              @blur="commitRename"
            />
            <span v-else class="path">{{ tag.name }}</span>
            <span class="actions">
              <button class="mini" @click="startRename(tag.id, tag.name)">重命名</button>
              <button class="mini danger" @click="removeTag(tag.id)">删除</button>
            </span>
          </div>
          <div v-if="library.tags.length === 0" class="hint">尚未创建标签</div>
        </section>

        <section>
          <div class="sec-head"><h4>导出默认值</h4></div>
          <div class="row">
            <span class="k">格式</span>
            <select
              :value="settings.data.exportDefaults.format"
              @change="patchExport({ format: ($event.target as HTMLSelectElement).value as ExportFormat })"
            >
              <option value="jpeg">JPEG</option>
              <option value="png">PNG</option>
              <option value="tiff">TIFF</option>
            </select>
          </div>
          <div class="row">
            <span class="k">JPEG 质量</span>
            <input
              class="range"
              type="range"
              min="10"
              max="100"
              :value="settings.data.exportDefaults.quality"
              @change="patchExport({ quality: Number(($event.target as HTMLInputElement).value) })"
            />
            <span class="mono val">{{ settings.data.exportDefaults.quality }}</span>
          </div>
          <div class="row">
            <span class="k">命名模板</span>
            <input
              class="text mono"
              :value="settings.data.exportDefaults.nameTemplate"
              @change="patchExport({ nameTemplate: ($event.target as HTMLInputElement).value })"
            />
          </div>
          <div class="row">
            <span class="k">覆盖策略</span>
            <select
              :value="settings.data.exportDefaults.overwrite"
              @change="
                patchExport({ overwrite: ($event.target as HTMLSelectElement).value as OverwritePolicy })
              "
            >
              <option value="skip">同名跳过</option>
              <option value="replace">覆盖</option>
              <option value="increment">自动编号</option>
            </select>
          </div>
          <label class="check">
            <input
              type="checkbox"
              :checked="settings.data.exportDefaults.keepExif"
              @change="
                patchExport({ keepExif: ($event.target as HTMLInputElement).checked })
              "
            />
            保留 EXIF
          </label>
          <label class="check">
            <input
              type="checkbox"
              :checked="settings.data.exportDefaults.keepIcc"
              @change="patchExport({ keepIcc: ($event.target as HTMLInputElement).checked })"
            />
            保留 ICC 配置
          </label>
        </section>

        <section>
          <div class="sec-head"><h4>快捷键</h4></div>
          <div class="keys">
            <span><kbd>← ↑ → ↓</kbd> 移动选中</span>
            <span><kbd>Enter</kbd> 打开对比</span>
            <span><kbd>Esc</kbd> 关闭</span>
            <span><kbd>Space</kbd> 上一张 / 下一张</span>
            <span><kbd>[</kbd> <kbd>]</kbd> 调整强度</span>
            <span><kbd>1</kbd>–<kbd>9</kbd> 快速选择 LUT</span>
            <span><kbd>Ctrl</kbd>+<kbd>A</kbd> 全选照片</span>
          </div>
        </section>
      </div>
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
  z-index: 170;
}
.dialog {
  width: 640px;
  max-height: 88vh;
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
  padding: 0 14px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-2);
}
.head b {
  font-size: 13px;
}
.spacer {
  flex: 1;
}
.body {
  padding: 6px 16px 16px;
  overflow-y: auto;
}
section {
  padding: 12px 0;
  border-bottom: 1px solid var(--line-soft);
}
section:last-child {
  border-bottom: none;
}
.sec-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
h4 {
  flex: 1;
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim-2);
  font-weight: 600;
}
.add-icon {
  width: 22px;
  height: 22px;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-dim);
  transition: color 0.12s, background 0.12s;
}
.add-icon:hover {
  background: var(--panel-3);
  color: var(--text);
}
.row.note {
  margin-top: -4px;
}
.row.note .hint {
  margin-bottom: 0;
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 9px;
}
.k {
  width: 82px;
  flex: none;
  font-size: 12px;
  color: var(--text-dim);
}
.seg {
  display: flex;
  border: 1px solid var(--line);
  border-radius: 5px;
  overflow: hidden;
}
.seg button {
  padding: 3px 14px;
  font-size: 12px;
  color: var(--text-dim);
  border-right: 1px solid var(--line);
}
.seg button:last-child {
  border-right: none;
}
.seg button.on {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.root-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 6px;
}
.path {
  flex: 1;
  font-size: 11.5px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.actions {
  display: flex;
  gap: 5px;
}
.mini {
  font-size: 11px;
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 1px 8px;
  color: var(--text-dim);
}
.mini:hover {
  color: var(--text);
  border-color: var(--text-dim-2);
}
.mini.danger:hover {
  color: var(--danger);
  border-color: var(--danger);
}
.inline-input {
  flex: 1;
  background: var(--panel-2);
  border: 1px solid var(--accent);
  border-radius: 4px;
  padding: 2px 8px;
  font-size: 12px;
  outline: none;
}
.hint {
  font-size: 11.5px;
  color: var(--text-dim-2);
  margin-bottom: 8px;
}
select,
.text {
  background: var(--panel-2);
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
  width: 150px;
  accent-color: var(--accent);
}
.val {
  font-size: 12px;
  color: var(--text);
}
.check {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--text-dim);
  margin-bottom: 6px;
  margin-left: 92px;
}
.keys {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
}
.keys span {
  font-size: 11.5px;
  color: var(--text-dim);
}
kbd {
  display: inline-block;
  border: 1px solid var(--line);
  border-bottom-width: 2px;
  border-radius: 3px;
  padding: 0 5px;
  font-size: 10.5px;
  background: var(--panel-2);
  color: var(--text);
  font-family: inherit;
}
</style>
