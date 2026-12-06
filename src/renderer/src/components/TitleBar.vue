<script setup lang="ts">
import { usePreviewStore } from '../stores/preview'
const preview = usePreviewStore()
defineEmits<{ export: []; prefs: [] }>()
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
.prefs {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
}
</style>
