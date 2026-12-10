<script setup lang="ts">
import { computed, nextTick, reactive, ref } from 'vue'
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'
import { useSettingsStore } from '../stores/settings'
import DirTreeNode from './DirTreeNode.vue'

const library = useLibraryStore()
const preview = usePreviewStore()
const settings = useSettingsStore()

/* ---- 照片目录 / LUT 两个分区的纵向拖拽 ---- */
let paneDragging = false

/** 分隔条自身高度（CSS 里是 5px） */
const RESIZER_H = 5

function startPaneDrag(e: PointerEvent): void {
  paneDragging = true
  try {
    ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  } catch {
    // 合成的 pointer 事件没有可捕获的指针，退化为普通拖动即可
  }
  // 拖动期间禁用文本选中，手一滑不会把侧栏文字刷成蓝底
  document.body.style.userSelect = 'none'
  window.addEventListener('pointermove', onPaneDrag)
  window.addEventListener('pointerup', endPaneDrag, { once: true })
}

/**
 * 拖动分隔条调整「照片目录 / LUT」两分区的高度比例。
 *
 * 关键是 freeSpace 必须**实测**：两个分区都是 flex-basis:0，
 * 实际可分空间 = 侧栏高 − 标签区高 − 分隔条高。标签区高度随标签数量变化
 * （0~190px），写死 190 会让比例换算出现缩放误差——按下后分隔条跟不上鼠标，
 * 越拖越偏。再减去半个分隔条高度，让分隔条始终停在指针正下方。
 */
function onPaneDrag(e: PointerEvent): void {
  if (!paneDragging) return
  const side = document.querySelector('.side') as HTMLElement | null
  if (!side) return
  const rect = side.getBoundingClientRect()
  const tag = side.querySelector('.tag-pane') as HTMLElement | null
  const tagH = tag ? tag.getBoundingClientRect().height : 0
  // 分隔条数量随面板折叠变化（2 条 / 1 条 / 0 条），按实际存在的那几条算
  const resH = side.querySelectorAll('.resizer-h').length * RESIZER_H
  const freeSpace = Math.max(100, rect.height - tagH - resH)
  const y = e.clientY - rect.top - RESIZER_H / 2
  settings.data.treePaneRatio = Math.min(0.8, Math.max(0.2, y / freeSpace))
}

function endPaneDrag(): void {
  paneDragging = false
  document.body.style.userSelect = ''
  window.removeEventListener('pointermove', onPaneDrag)
  void settings.patch({ treePaneRatio: settings.data.treePaneRatio })
}

/* ---- 标签区高度拖拽 ---- */
let tagDragging = false
/** 标签区高度范围（px）：太矮放不下标签，太高会把上面两个分区挤没 */
const TAG_MIN_H = 80
const TAG_MAX_H = 420

function startTagDrag(e: PointerEvent): void {
  tagDragging = true
  try {
    ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  } catch {
    // 合成事件没有可捕获的指针
  }
  document.body.style.userSelect = 'none'
  window.addEventListener('pointermove', onTagDrag)
  window.addEventListener('pointerup', endTagDrag, { once: true })
}

function onTagDrag(e: PointerEvent): void {
  if (!tagDragging) return
  const side = document.querySelector('.side') as HTMLElement | null
  if (!side) return
  const rect = side.getBoundingClientRect()
  // 指针到侧栏底部的距离就是标签区高度（再减去半个分隔条，让它停在指针正下方）
  const h = rect.bottom - e.clientY - RESIZER_H / 2
  // 上限同时受侧栏高度约束，避免把照片/LUT 分区挤成 0
  const max = Math.max(TAG_MIN_H, Math.min(TAG_MAX_H, rect.height * 0.6))
  settings.data.tagPaneHeight = Math.round(Math.min(max, Math.max(TAG_MIN_H, h)))
}

function endTagDrag(): void {
  tagDragging = false
  document.body.style.userSelect = ''
  window.removeEventListener('pointermove', onTagDrag)
  void settings.patch({ tagPaneHeight: settings.data.tagPaneHeight })
}

/* ---- LUT 强度：全局唯一，从 LUT 面板控制 ---- */
const intensityOpen = ref(false)

function setIntensity(raw: string): void {
  const v = Number(raw) / 100
  if (Number.isFinite(v)) preview.setIntensity(v)
}

const newTag = ref('')
const addingTag = ref(false)
/** 正在改名的新标签 id（点「+」时立即创建，输入框用于改名） */
const editingTagId = ref<number | null>(null)

const lutsByDir = computed(() => {
  const groups = new Map<string, typeof preview.filteredLuts>()
  for (const lut of preview.filteredLuts) {
    const key = lut.dirName || 'LUT 根目录'
    const list = groups.get(key) ?? []
    list.push(lut)
    groups.set(key, list)
  }
  return Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0], 'zh'))
})

const lutRoots = computed(() => library.roots.filter((r) => r.kind === 'lut'))

/* ------------------------------------------------------------------ */
/* LUT 分组折叠（状态持久化在本地 localStorage，不写数据库）             */
/* ------------------------------------------------------------------ */

/* ---- 三个面板的整体折叠（照片目录 / LUT / 标签） ---- */
type PaneKey = 'tree' | 'lut' | 'tag'
const PANE_COLLAPSE_KEY = 'lutelier.paneCollapsed'

function loadPaneCollapse(): Record<PaneKey, boolean> {
  const fallback: Record<PaneKey, boolean> = { tree: false, lut: false, tag: false }
  try {
    const raw = localStorage.getItem(PANE_COLLAPSE_KEY)
    if (!raw) return fallback
    const p = JSON.parse(raw) as Partial<Record<PaneKey, boolean>>
    for (const k of ['tree', 'lut', 'tag'] as PaneKey[]) {
      if (typeof p[k] === 'boolean') fallback[k] = p[k] as boolean
    }
  } catch {
    // localStorage 不可用时用默认值
  }
  return fallback
}

const paneCollapsed = reactive<Record<PaneKey, boolean>>(loadPaneCollapse())

function togglePane(k: PaneKey): void {
  paneCollapsed[k] = !paneCollapsed[k]
  try {
    localStorage.setItem(PANE_COLLAPSE_KEY, JSON.stringify({ ...paneCollapsed }))
  } catch {
    // 仅影响持久化
  }
}

const COLLAPSE_KEY = 'lutelier.lutGroupsCollapsed'

function loadCollapsedGroups(): string[] {
  try {
    const raw = localStorage.getItem(COLLAPSE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

const collapsedGroups = reactive(new Set<string>(loadCollapsedGroups()))

function isGroupCollapsed(name: string): boolean {
  return collapsedGroups.has(name)
}

function toggleGroup(name: string): void {
  if (collapsedGroups.has(name)) collapsedGroups.delete(name)
  else collapsedGroups.add(name)
  try {
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsedGroups]))
  } catch {
    // localStorage 不可用时仅影响持久化，不影响折叠本身
  }
}

async function addPhotoRoot(): Promise<void> {
  const res = await window.lutelier.dir.pick('photo')
  if (!res.ok || res.data.length === 0) return
  await library.addRoot(res.data, 'photo')
  await library.buildPhotoTree()
}

async function addLutRoot(): Promise<void> {
  const res = await window.lutelier.dir.pick('lut')
  if (!res.ok || res.data.length === 0) return
  await library.addRoot(res.data, 'lut')
}

async function removeRoot(id: number, kind: 'photo' | 'lut'): Promise<void> {
  await library.removeRoot(id)
  if (kind === 'photo') await library.buildPhotoTree()
}

/** 目录树节点 → 根目录 id（仅根节点返回，子目录返回 undefined） */
function rootIdFor(path: string): number | undefined {
  return library.roots.find((r) => r.kind === 'photo' && r.path === path)?.id
}

async function onRemoveRoot(rootId: number): Promise<void> {
  await removeRoot(rootId, 'photo')
}

function selectLut(id: number): void {
  void preview.setEffectiveLut(id)
}

/* ---- 拖拽排序 ---- */
const dragId = ref<number | null>(null)

function onDragStart(lutId: number, e: DragEvent): void {
  dragId.value = lutId
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(lutId))
  }
}

async function onDrop(targetId: number): Promise<void> {
  const from = dragId.value
  dragId.value = null
  if (from == null || from === targetId) return

  const ids = preview.filteredLuts.map((l) => l.id)
  const fromIdx = ids.indexOf(from)
  const toIdx = ids.indexOf(targetId)
  if (fromIdx < 0 || toIdx < 0) return

  ids.splice(fromIdx, 1)
  ids.splice(toIdx, 0, from)
  await library.reorderLuts(ids)
}

/**
 * 点「+」：立即创建标签并进入改名状态。
 * 标签先落地，输入框用于命名；失焦时若名称为空则删除这个刚建的标签。
 */
async function startAddTag(): Promise<void> {
  if (addingTag.value) return
  const tag = await library.createTag('新标签')
  if (!tag) return
  editingTagId.value = tag.id
  newTag.value = ''
  addingTag.value = true
  preview.toggleTag(tag.id)
  // 输入框自动获得焦点，直接打字即可；未填写就离开则删除该标签
  await nextTick()
  tagInputEl?.focus()
  tagInputEl?.select()
}

let tagInputEl: HTMLInputElement | null = null
function setTagInput(el: unknown): void {
  tagInputEl = (el as HTMLInputElement | null) ?? null
}

/** 结束改名：有名称则保存，空名称则删除该标签 */
async function finishTagEdit(): Promise<void> {
  if (!addingTag.value || editingTagId.value == null) return
  const id = editingTagId.value
  const name = newTag.value.trim()
  addingTag.value = false
  editingTagId.value = null
  newTag.value = ''

  if (name) {
    await library.renameTag(id, name)
    return
  }
  // 名称为空 → 删除刚创建的标签，并取消其筛选
  if (preview.activeTagIds.includes(id)) preview.toggleTag(id)
  await library.removeTag(id)
}

function cancelTag(): void {
  addingTag.value = false
  editingTagId.value = null
  newTag.value = ''
}

/* ---- LUT 名称搜索 ---- */
const lutSearchOpen = ref(false)
const lutQueryDraft = ref('')

let lutSearchEl: HTMLInputElement | null = null
function setLutSearchInput(el: unknown): void {
  lutSearchEl = (el as HTMLInputElement | null) ?? null
}

async function toggleLutSearch(): Promise<void> {
  if (lutSearchOpen.value) {
    closeLutSearch()
    return
  }
  lutSearchOpen.value = true
  lutQueryDraft.value = preview.lutQuery
  await nextTick()
  lutSearchEl?.focus()
  lutSearchEl?.select()
}

/** 回车确认：把输入框内容正式写入筛选条件 */
function applyLutSearch(): void {
  preview.setLutQuery(lutQueryDraft.value)
}

function closeLutSearch(): void {
  lutSearchOpen.value = false
  lutQueryDraft.value = ''
  preview.setLutQuery('')
}
</script>

<template>
  <aside class="side">
    <!-- 照片目录 -->
    <section
      class="pane tree-pane"
      :class="{ collapsed: paneCollapsed.tree }"
      :style="{
        flex: paneCollapsed.tree
          ? '0 0 auto'
          : paneCollapsed.lut
            ? '1 1 0'
            : `${settings.data.treePaneRatio} 1 0`
      }"
    >
      <div class="pane-head">
        <span class="pane-title" @click="togglePane('tree')">
          <span class="pane-caret" :class="{ open: !paneCollapsed.tree }">▶</span>
          照片目录
        </span>
        <button class="mini" title="添加照片目录" @click="addPhotoRoot">+</button>
      </div>
      <div v-show="!paneCollapsed.tree" class="pane-body">
        <DirTreeNode
          v-for="node in library.tree"
          :key="node.path"
          :node="node"
          :depth="0"
          :root-id="rootIdFor(node.path)"
          @remove="onRemoveRoot"
        />
        <div v-if="library.tree.length === 0" class="empty-hint">尚未添加照片目录</div>
      </div>
    </section>

    <div
      v-if="!paneCollapsed.tree && !paneCollapsed.lut"
      class="resizer-h"
      title="拖动调整两个分区高度"
      @pointerdown="startPaneDrag"
    />

    <!-- LUT 列表 -->
    <section
      class="pane lut-pane"
      :class="{ collapsed: paneCollapsed.lut }"
      :style="{
        flex: paneCollapsed.lut
          ? '0 0 auto'
          : paneCollapsed.tree
            ? '1 1 0'
            : `${1 - settings.data.treePaneRatio} 1 0`
      }"
    >
      <div class="pane-head lut-head">
        <span class="lut-title pane-title" @click="togglePane('lut')">
          <span class="pane-caret" :class="{ open: !paneCollapsed.lut }">▶</span>
          LUT <span class="count">· {{ preview.filteredLuts.length }}</span>
        </span>
        <span class="head-actions">
          <button
            class="icon-btn"
            :class="{ on: intensityOpen }"
            title="LUT 强度（对所有 LUT 与照片统一生效）"
            @click="intensityOpen = !intensityOpen"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
              <path
                d="M3.5 8h9M16.5 8h4M3.5 16h4M12 16h8.5"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
              />
              <circle cx="14.8" cy="8" r="2.1" fill="none" stroke="currentColor" stroke-width="1.8" />
              <circle cx="9.2" cy="16" r="2.1" fill="none" stroke="currentColor" stroke-width="1.8" />
            </svg>
          </button>
          <button
            class="icon-btn"
            :class="{ off: preview.bypassLut }"
            :title="
              preview.bypassLut
                ? '预览旁通中：点击恢复应用 LUT'
                : '旁通预览：只看原图，不影响导出'
            "
            @click="preview.toggleBypass()"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
              <path
                d="M1.8 12S5.2 5.6 12 5.6 22.2 12 22.2 12 18.8 18.4 12 18.4 1.8 12 1.8 12Z"
                fill="none"
                stroke="currentColor"
                stroke-width="1.7"
                stroke-linejoin="round"
              />
              <circle cx="12" cy="12" r="3.1" fill="currentColor" />
            </svg>
            <span class="eye-slash" />
          </button>
          <button
            class="icon-btn"
            :class="{ on: lutSearchOpen || preview.lutQuery }"
            title="搜索 LUT 名称"
            @click="toggleLutSearch"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
              <circle
                cx="10.5"
                cy="10.5"
                r="6.2"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
              />
              <path
                d="M15.2 15.2 20 20"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
              />
            </svg>
          </button>
          <button class="icon-btn" title="添加 LUT 目录" @click="addLutRoot">
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
              <path
                d="M12 5v14M5 12h14"
                fill="none"
                stroke="currentColor"
                stroke-width="1.9"
                stroke-linecap="round"
              />
            </svg>
          </button>
        </span>
      </div>
      <div v-if="intensityOpen && !paneCollapsed.lut" class="lut-intensity">
        <div class="li-head">
          <span>LUT 强度</span>
          <span class="mono">{{ Math.round(preview.intensity * 100) }}%</span>
        </div>
        <input
          class="li-slider"
          type="range"
          min="0"
          max="100"
          :value="Math.round(preview.intensity * 100)"
          @input="setIntensity(($event.target as HTMLInputElement).value)"
        />
        <div class="li-hint">全局生效：同时作用于所有 LUT 与照片</div>
      </div>
      <div v-if="lutSearchOpen" class="lut-search">
        <input
          :ref="setLutSearchInput"
          v-model="lutQueryDraft"
          placeholder="输入名称，回车过滤"
          @keydown.enter="applyLutSearch"
          @keydown.esc="closeLutSearch"
        />
      </div>
      <div v-show="!paneCollapsed.lut" class="pane-body">
        <template v-for="[dirName, list] in lutsByDir" :key="dirName">
          <button
            class="group-head"
            :class="{ 'has-active': list.some((l) => l.id === preview.effectiveLutId) }"
            :aria-expanded="!isGroupCollapsed(dirName)"
            :title="isGroupCollapsed(dirName) ? '展开分组' : '折叠分组'"
            @click="toggleGroup(dirName)"
          >
            <span class="group-caret" :class="{ open: !isGroupCollapsed(dirName) }">▶</span>
            <span class="group-name">{{ dirName }}</span>
            <span class="group-count">{{ list.length }}</span>
          </button>
          <template v-if="!isGroupCollapsed(dirName)">
            <button
              v-for="lut in list"
              :key="lut.id"
              class="lut-item"
              :class="{ on: preview.effectiveLutId === lut.id, bad: lut.status !== 'valid' }"
              :title="lut.status === 'invalid' ? lut.error : lut.path"
              draggable="true"
              @click="selectLut(lut.id)"
              @dragstart="onDragStart(lut.id, $event)"
              @dragover.prevent
              @drop.prevent="onDrop(lut.id)"
            >
              <span class="dot" />
              <span class="name">{{ lut.name }}</span>
              <span v-if="lut.format === '3dl'" class="badge">3dl</span>
              <span v-if="lut.status === 'missing'" class="badge warn">失效</span>
              <span v-if="lut.status === 'invalid'" class="badge warn">错误</span>
            </button>
          </template>
        </template>
        <div v-if="preview.filteredLuts.length === 0" class="empty-hint">
          {{ lutRoots.length === 0 ? '尚未添加 LUT 目录' : '没有匹配的 LUT' }}
        </div>
      </div>
    </section>

    <div
      v-if="!paneCollapsed.tag"
      class="resizer-h tag-resizer"
      title="拖动调整标签栏高度"
      @pointerdown="startTagDrag"
    />

    <!-- 标签 -->
    <section
      class="pane tag-pane"
      :class="{ collapsed: paneCollapsed.tag }"
      :style="paneCollapsed.tag ? {} : { height: settings.data.tagPaneHeight + 'px' }"
    >
      <div class="pane-head">
        <span class="pane-title" @click="togglePane('tag')">
          <span class="pane-caret" :class="{ open: !paneCollapsed.tag }">▶</span>
          标签
        </span>
        <button class="mini" title="新建标签" @click="startAddTag">+</button>
      </div>
      <div v-show="!paneCollapsed.tag" class="pane-body">
        <div class="tag-list">
          <template v-for="tag in library.tags" :key="tag.id">
            <input
              v-if="editingTagId === tag.id"
              :ref="setTagInput"
              v-model="newTag"
              class="tag-edit"
              placeholder="标签名，留空则删除"
              @keydown.enter="finishTagEdit"
              @keydown.esc="cancelTag"
              @blur="finishTagEdit"
            />
            <button
              v-else
              class="chip"
              :class="{ on: preview.activeTagIds.includes(tag.id) }"
              @click="preview.toggleTag(tag.id)"
            >
              {{ tag.name }}
            </button>
          </template>
          <button
            v-if="preview.activeTagIds.length > 0"
            class="chip add"
            @click="preview.clearTags()"
          >
            清除筛选
          </button>
        </div>
        <div v-if="library.tags.length === 0" class="empty-hint">尚未创建标签</div>
      </div>
    </section>
  </aside>
</template>

<style scoped>
.side {
  flex: none;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  min-height: 0;
  overflow: hidden;
}

.pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.lut-head {
  padding-right: 8px;
}
/* 面板标题可点击折叠 */
.pane-title {
  display: flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  user-select: none;
}
.pane-caret {
  display: inline-block;
  font-size: 8px;
  line-height: 1;
  color: var(--text-dim-2);
  transition: transform 0.12s;
  transform: rotate(0deg);
}
.pane-caret.open {
  transform: rotate(90deg);
}
/* 折叠后面板只保留标题栏高度 */
.pane.collapsed {
  flex: 0 0 auto;
}
.lut-title {
  white-space: nowrap;
}
.head-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 2px;
}
.icon-btn {
  position: relative;
  width: 22px;
  height: 22px;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-dim);
  transition: color 0.12s, background 0.12s;
}
.icon-btn:hover {
  background: var(--panel-3);
  color: var(--text);
}
.icon-btn.off {
  color: var(--warn);
}
.icon-btn.on {
  color: var(--accent);
}
.eye-slash {
  position: absolute;
  left: 4px;
  right: 4px;
  top: 50%;
  height: 1.5px;
  background: currentColor;
  border-radius: 1px;
  transform: rotate(-45deg) scaleX(0);
  transform-origin: center;
  transition: transform 0.12s;
}
.icon-btn.off .eye-slash {
  transform: rotate(-45deg) scaleX(1);
}
.lut-intensity {
  flex: none;
  margin: 0 10px 6px;
  padding: 7px 9px 8px;
  background: var(--panel-2);
  border: 1px solid var(--line);
  border-radius: 5px;
}
.li-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--text-dim);
  margin-bottom: 4px;
}
.li-head .mono {
  font-family: var(--mono, ui-monospace, monospace);
  color: var(--text);
}
.li-slider {
  width: 100%;
  accent-color: var(--accent);
}
.li-hint {
  margin-top: 3px;
  font-size: 10.5px;
  color: var(--text-dim);
  opacity: 0.8;
  line-height: 1.3;
}

.lut-search {
  flex: none;
  padding: 0 10px 6px;
}
.lut-search input {
  width: 100%;
  background: var(--panel-2);
  border: 1px solid var(--accent);
  border-radius: 4px;
  padding: 3px 8px;
  font-size: 11.5px;
  color: var(--text);
  outline: none;
}

.resizer-h {
  height: 5px;
  flex: none;
  cursor: row-resize;
  position: relative;
  background: var(--panel);
}
.resizer-h::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 2px;
  height: 1px;
  background: var(--line);
  transition: background 0.12s;
}
.resizer-h:hover::after,
.resizer-h:active::after {
  background: var(--accent);
  height: 2px;
  top: 1.5px;
}
.tag-pane {
  /* 高度由内联样式（settings.tagPaneHeight）决定 */
  flex: 0 0 auto;
  min-height: 0;
}

.pane-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px 6px;
  font-size: 10.5px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim-2);
  font-weight: 600;
  flex: none;
}
.pane-head .count {
  font-size: 10.5px;
  color: var(--text-dim-2);
  font-variant-numeric: tabular-nums;
}
.mini {
  margin-left: auto;
  width: 18px;
  height: 18px;
  border-radius: 4px;
  color: var(--text-dim);
  font-size: 14px;
  line-height: 1;
}
.mini:hover {
  background: var(--panel-3);
  color: var(--text);
}

.pane-body {
  flex: 1;
  overflow-y: auto;
  padding: 0 6px 8px;
  min-height: 0;
}

.group-head {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  padding: 8px 10px 3px;
  border: none;
  background: none;
  text-align: left;
  font-size: 10.5px;
  color: var(--text-dim-2);
  white-space: nowrap;
  overflow: hidden;
  cursor: pointer;
}
.group-head:hover {
  color: var(--text-dim);
}
/* 折叠组里包含当前生效 LUT 时给出提示 */
.group-head.has-active {
  color: var(--accent);
}
.group-caret {
  width: 9px;
  flex: none;
  font-size: 8px;
  opacity: 0.7;
  transition: transform 0.12s;
}
.group-caret.open {
  transform: rotate(90deg);
}
.group-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
}
.group-count {
  flex: none;
  opacity: 0.6;
  font-variant-numeric: tabular-nums;
}

.lut-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  text-align: left;
  padding: 4px 10px;
  border-radius: 4px;
  font-size: 12px;
  color: var(--text-dim);
  /* 大量 LUT 时，屏幕外的行跳过布局与绘制（Chromium 支持） */
  content-visibility: auto;
  contain-intrinsic-size: auto 26px;
}
.lut-item:hover {
  background: var(--panel-3);
  color: var(--text);
}
.lut-item.on {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.lut-item.bad {
  opacity: 0.6;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.55;
  flex: none;
}
.name {
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.badge {
  font-size: 9.5px;
  border: 1px solid var(--line);
  border-radius: 3px;
  padding: 0 4px;
  color: var(--text-dim-2);
}
.badge.warn {
  border-color: var(--danger);
  color: var(--danger);
}

.tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  padding: 4px 6px;
}
.tag-new {
  padding: 4px 6px;
}
.tag-edit {
  width: 96px;
  background: var(--panel-2);
  border: 1px solid var(--accent);
  border-radius: 4px;
  padding: 2px 7px;
  font-size: 11px;
  color: var(--text);
  outline: none;
}
.tag-edit:focus {
  border-color: var(--accent);
}

.empty-hint {
  padding: 8px 12px;
  font-size: 11.5px;
  color: var(--text-dim-2);
}
.root-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 6px 8px 2px;
}
.mini-text {
  font-size: 10.5px;
  color: var(--text-dim-2);
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 1px 6px;
}
.mini-text:hover {
  color: var(--danger);
  border-color: var(--danger);
}
</style>
