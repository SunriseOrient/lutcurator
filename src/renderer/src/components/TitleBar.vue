<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { APP_RELEASES_URL } from '@shared/app-info'
import { usePreviewStore } from '../stores/preview'

const preview = usePreviewStore()
const emit = defineEmits<{ export: []; prefs: []; about: [] }>()

const menuOpen = ref(false)
const menuRoot = ref<HTMLElement | null>(null)

function onDocPointerDown(e: PointerEvent): void {
  if (!menuOpen.value) return
  const root = menuRoot.value
  if (root && !root.contains(e.target as Node)) menuOpen.value = false
}

function onDocKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || !menuOpen.value) return
  // 捕获阶段先关菜单，避免同一次 Esc 又去关闭其它弹层
  e.stopPropagation()
  menuOpen.value = false
}

function openAbout(): void {
  menuOpen.value = false
  emit('about')
}

function openReleases(): void {
  menuOpen.value = false
  void window.lutelier.shell.openExternal(APP_RELEASES_URL)
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown)
  document.addEventListener('keydown', onDocKeyDown, true)
})

onUnmounted(() => {
  document.removeEventListener('pointerdown', onDocPointerDown)
  document.removeEventListener('keydown', onDocKeyDown, true)
})
</script>

<template>
  <header class="titlebar">
    <div class="logo">
      <span class="logo-mark" aria-hidden="true" />
      <span>LUTelier</span>
    </div>
    <div class="seg">
      <button
        class="seg-btn"
        :class="{ on: preview.mode === 'lut' }"
        @click="preview.setMode('lut')"
      >
        LUT 浏览
      </button>
      <button
        class="seg-btn"
        :class="{ on: preview.mode === 'photo' }"
        @click="preview.setMode('photo')"
      >
        相片浏览
      </button>
    </div>
    <div class="spacer" />
    <button class="btn ghost prefs" title="首选项" @click="$emit('prefs')">
      <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
        <path
          d="M4 7h16M4 12h16M4 17h16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
        />
        <circle cx="9" cy="7" r="2.1" fill="var(--panel)" stroke="currentColor" stroke-width="1.7" />
        <circle cx="15" cy="12" r="2.1" fill="var(--panel)" stroke="currentColor" stroke-width="1.7" />
        <circle cx="10" cy="17" r="2.1" fill="var(--panel)" stroke="currentColor" stroke-width="1.7" />
      </svg>
      <span>首选项</span>
    </button>
    <div ref="menuRoot" class="about-wrap">
      <button
        class="btn ghost about"
        :class="{ open: menuOpen }"
        title="关于"
        aria-haspopup="menu"
        :aria-expanded="menuOpen"
        @click="menuOpen = !menuOpen"
      >
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
          <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.7" />
          <path
            d="M12 11v5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
          />
          <circle cx="12" cy="7.6" r="1.1" fill="currentColor" />
        </svg>
        <span>关于</span>
      </button>

      <div v-if="menuOpen" class="menu" role="menu">
        <button class="menu-item" role="menuitem" @click="openAbout">
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
            <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.6" />
            <path
              d="M12 11v5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
            />
            <circle cx="12" cy="8" r="1" fill="currentColor" />
          </svg>
          <span>版本信息</span>
        </button>
        <button class="menu-item" role="menuitem" @click="openReleases">
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
            <path
              d="M5 7h14M5 12h14M5 17h9"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linecap="round"
            />
          </svg>
          <span>更新日志</span>
        </button>
      </div>
    </div>
    <button class="btn" @click="$emit('export')">导出</button>
  </header>
</template>

<style scoped>
.titlebar {
  height: var(--titlebar-height);
  flex: none;
  display: flex;
  align-items: center;
  gap: 14px;
  /* 右侧留出系统窗口按钮（最小化/最大化/关闭）的位置 */
  padding: 0 150px 0 14px;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
  -webkit-app-region: drag;
  user-select: none;
  /* 让「关于」下拉菜单盖在下方内容之上 */
  position: relative;
  z-index: 60;
}
.titlebar button {
  -webkit-app-region: no-drag;
}
.logo {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  letter-spacing: 0.02em;
  font-size: 14px;
}
/* 图形来自 docs/photo.svg（构建用副本在 assets/photo.svg）。
   作为遮罩 + currentColor：暗色主题下变白，亮色主题下变黑。 */
.logo-mark {
  width: 20px;
  height: 20px;
  flex: none;
  background-color: currentColor;
  -webkit-mask: url('../assets/photo.svg') center / contain no-repeat;
  mask: url('../assets/photo.svg') center / contain no-repeat;
}
.seg {
  display: flex;
  border: 1px solid var(--line);
  border-radius: 5px;
  overflow: hidden;
}
.seg-btn {
  padding: 4px 14px;
  font-size: 12px;
  color: var(--text-dim);
  border-right: 1px solid var(--line);
}
.seg-btn:last-child {
  border-right: none;
}
.seg-btn.on {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.spacer {
  flex: 1;
}
.prefs,
.about {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
}
.about.open {
  color: var(--text);
  background: var(--panel-3);
}

.about-wrap {
  position: relative;
  -webkit-app-region: no-drag;
}
.menu {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  min-width: 172px;
  padding: 4px;
  background: var(--panel-2);
  border: 1px solid var(--line);
  border-radius: 6px;
  box-shadow: var(--shadow);
  z-index: 90;
}
.menu-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 7px 10px;
  border-radius: 4px;
  font-size: 12px;
  color: var(--text-dim);
  text-align: left;
  white-space: nowrap;
}
.menu-item svg {
  flex: none;
}
.menu-item:hover {
  background: var(--panel-3);
  color: var(--text);
}
</style>
