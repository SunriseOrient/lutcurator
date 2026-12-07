<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import TitleBar from './components/TitleBar.vue'
import SideNav from './components/SideNav.vue'
import ToolBar from './components/ToolBar.vue'
import GridView from './components/GridView.vue'
import StatusBar from './components/StatusBar.vue'
import CompareModal from './components/CompareModal.vue'
import ExportDialog from './components/ExportDialog.vue'
import Welcome from './components/Welcome.vue'
import Preferences from './components/Preferences.vue'
import AboutDialog from './components/AboutDialog.vue'
import { useSettingsStore } from './stores/settings'
import { useLibraryStore } from './stores/library'
import { usePreviewStore } from './stores/preview'
import { useTaskStore } from './stores/task'
import { runParityCheck } from './gl/engine'

const settings = useSettingsStore()
const library = useLibraryStore()
const preview = usePreviewStore()
const task = useTaskStore()

const booting = ref(true)
const showWelcome = ref(false)
const showExport = ref(false)
const showPrefs = ref(false)
const showAbout = ref(false)
const exportOrigin = ref<'title-bar' | 'compare-modal'>('title-bar')
let offIndex: (() => void) | null = null

const hasData = computed(() => library.roots.length > 0)

onMounted(async () => {
  task.bind()
  // 设置读取与库数据加载互不依赖，并行启动
  await Promise.all([settings.load(), library.init()])
  await library.buildPhotoTree()
  await preview.init()

  offIndex = window.lutelier.events.onIndexUpdated(() => scheduleIndexRefresh())

  booting.value = false
  if (!hasData.value) showWelcome.value = true
  else void runScan()

  window.addEventListener('keydown', onGlobalKey)

  // 供自动化验证调用：window.__lutelierParity(photoId, lutId, intensity)
  ;(window as unknown as Record<string, unknown>)['__lutelierParity'] = runParityCheck
})

onUnmounted(() => {
  offIndex?.()
  if (indexTimer) clearTimeout(indexTimer)
  window.removeEventListener('keydown', onGlobalKey)
})

/* ------------------------------------------------------------------ */
/* 索引更新：多个根目录会连续发事件，合并成一次全量刷新                  */
/* ------------------------------------------------------------------ */

let indexTimer: ReturnType<typeof setTimeout> | null = null
let indexRefreshing = false
let indexQueued = false

function scheduleIndexRefresh(): void {
  if (indexTimer) clearTimeout(indexTimer)
  indexTimer = setTimeout(() => {
    indexTimer = null
    void refreshAfterIndex()
  }, 300)
}

async function refreshAfterIndex(): Promise<void> {
  if (indexRefreshing) {
    indexQueued = true
    return
  }
  indexRefreshing = true
  try {
    await library.reloadLuts()
    await library.refreshPhotos()

    // 索引完成后，如果当前目录仍为空，向下寻找第一个含照片的目录
    if (library.photos.length === 0) {
      const root = library.roots.find((r) => r.kind === 'photo')
      if (root) await library.openFirstNonEmptyDir(root.path)
    }
    await library.buildPhotoTree()

    // 首次索引完成后把底图补上
    if (preview.basePhotoId == null && library.photos[0]) {
      preview.setBasePhoto(library.photos[0].id)
      preview.togglePhotoSelection(library.photos[0].id, 'single')
    }
    if (preview.effectiveLutId == null) {
      const first = library.luts.find((l) => l.status === 'valid')
      if (first) void preview.setEffectiveLut(first.id)
    }
  } finally {
    indexRefreshing = false
    if (indexQueued) {
      indexQueued = false
      scheduleIndexRefresh()
    }
  }
}

async function runScan(): Promise<void> {
  if (library.roots.length === 0) return
  try {
    await library.scanAll()
  } catch (e) {
    task.toast(e instanceof Error ? e.message : String(e), 'error')
  }
}

function openExport(from: 'title-bar' | 'compare-modal'): void {
  exportOrigin.value = from
  showExport.value = true
}

/* ---- 左栏宽度拖拽 ---- */
let sidebarDragging = false

function startSidebarDrag(e: PointerEvent): void {
  sidebarDragging = true
  ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  window.addEventListener('pointermove', onSidebarDrag)
  window.addEventListener('pointerup', endSidebarDrag, { once: true })
}

function onSidebarDrag(e: PointerEvent): void {
  if (!sidebarDragging) return
  settings.data.sidebarWidth = Math.min(520, Math.max(190, e.clientX))
}

function endSidebarDrag(): void {
  sidebarDragging = false
  window.removeEventListener('pointermove', onSidebarDrag)
  void settings.patch({ sidebarWidth: settings.data.sidebarWidth })
}

function openFocused(): void {
  const total = preview.gridLength()
  if (total === 0) return
  const index = Math.min(preview.focusIndex, total - 1)

  if (preview.mode === 'lut') {
    const lut = preview.filteredLuts[index]
    if (lut) preview.openCompare(lut.id)
    return
  }
  const photo = preview.filteredPhotos[index]
  if (!photo) return
  preview.setBasePhoto(photo.id)
  preview.togglePhotoSelection(photo.id, 'single')
  if (preview.effectiveLutId != null) preview.openCompare(preview.effectiveLutId)
}

function onGlobalKey(e: KeyboardEvent): void {
  const tag = (e.target as HTMLElement)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return

  if (e.key === 'Escape') {
    if (showPrefs.value) showPrefs.value = false
    else if (showAbout.value) showAbout.value = false
    else if (showExport.value) showExport.value = false
    else if (preview.modalOpen) {
      // 最大化时先还原窗口，再按一次才关闭弹窗
      if (preview.compareMaximized) preview.setCompareMaximized(false)
      else preview.closeCompare()
    }
    return
  }

  if (preview.modalOpen || showExport.value || showPrefs.value || showAbout.value) return

  const total = preview.gridLength()

  if (e.ctrlKey && e.key.toLowerCase() === 'a' && preview.mode === 'photo') {
    e.preventDefault()
    preview.selectAllPhotos()
    return
  }

  // 1-9：快速选择前 9 支 LUT 作为生效 LUT
  if (/^[1-9]$/.test(e.key) && preview.mode === 'photo') {
    const lut = preview.filteredLuts[Number(e.key) - 1]
    if (lut) {
      e.preventDefault()
      void preview.setEffectiveLut(lut.id)
    }
    return
  }

  switch (e.key) {
    case 'ArrowLeft':
      e.preventDefault()
      preview.setFocus(preview.focusIndex - 1, total)
      break
    case 'ArrowRight':
      e.preventDefault()
      preview.setFocus(preview.focusIndex + 1, total)
      break
    case 'ArrowUp':
      e.preventDefault()
      preview.setFocus(preview.focusIndex - 5, total)
      break
    case 'ArrowDown':
      e.preventDefault()
      preview.setFocus(preview.focusIndex + 5, total)
      break
    case 'Enter':
      e.preventDefault()
      openFocused()
      break
    case ' ':
      if (preview.mode === 'photo') {
        e.preventDefault()
        const next = Math.min(preview.focusIndex + 1, Math.max(0, total - 1))
        preview.setFocus(next, total)
        const photo = preview.filteredPhotos[next]
        if (photo) {
          preview.setBasePhoto(photo.id)
          preview.togglePhotoSelection(photo.id, 'single')
        }
      }
      break
    default:
      break
  }
}
</script>

<template>
  <div class="app">
    <TitleBar
      @export="openExport('title-bar')"
      @prefs="showPrefs = true"
      @about="showAbout = true"
    />

    <div class="body">
      <SideNav :style="{ width: settings.data.sidebarWidth + 'px' }" />
      <div
        class="resizer-v"
        title="拖动调整侧栏宽度"
        @pointerdown="startSidebarDrag"
      />
      <main class="main">
        <ToolBar @export="openExport('title-bar')" />
        <GridView />
        <StatusBar />
      </main>
    </div>

    <CompareModal v-if="preview.modalOpen" @export="openExport('compare-modal')" />
    <ExportDialog
      v-if="showExport"
      :origin="exportOrigin"
      @close="showExport = false"
    />
    <Preferences v-if="showPrefs" @close="showPrefs = false" />
    <AboutDialog v-if="showAbout" @close="showAbout = false" />
    <Welcome v-if="showWelcome && !booting" @done="showWelcome = false" @scan="runScan" />

    <div v-if="booting" class="boot">
      <div class="boot-logo">LUTelier</div>
      <div class="boot-bar skeleton" />
    </div>

    <div class="toast-wrap">
      <div
        v-for="t in task.toasts"
        :key="t.id"
        class="toast"
        :class="t.kind"
      >
        {{ t.text }}
      </div>
    </div>
  </div>
</template>

<style scoped>
.app {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}

.body {
  flex: 1;
  display: flex;
  min-height: 0;
}

.main {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--bg);
}

.resizer-v {
  width: 5px;
  flex: none;
  cursor: col-resize;
  background: transparent;
  position: relative;
  z-index: 5;
}
.resizer-v::after {
  content: '';
  position: absolute;
  inset: 0 2px;
  background: var(--line-soft);
  transition: background 0.12s;
}
.resizer-v:hover::after,
.resizer-v:active::after {
  background: var(--accent);
}

.boot {
  position: fixed;
  inset: 0;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 24px;
  z-index: 200;
}

.boot-logo {
  font-size: 24px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: var(--text);
}

.boot-bar {
  width: 220px;
  height: 4px;
  border-radius: 2px;
}
</style>
