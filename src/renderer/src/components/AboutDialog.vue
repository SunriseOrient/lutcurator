<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { AppInfo } from '@shared/types'
import { APP_NAME, APP_RELEASES_URL } from '@shared/app-info'
import logoUrl from '../assets/logo.svg'
import CloseButton from './CloseButton.vue'

defineEmits<{ close: [] }>()

const info = ref<AppInfo | null>(null)

onMounted(async () => {
  const res = await window.lutelier.app.info()
  if (res.ok) info.value = res.data
})

function openReleases(): void {
  void window.lutelier.shell.openExternal(info.value?.releasesUrl ?? APP_RELEASES_URL)
}
</script>

<template>
  <div class="overlay" @click.self="$emit('close')">
    <div class="dialog about">
      <header class="head">
        <b>关于</b>
        <span class="spacer" />
        <CloseButton @close="$emit('close')" />
      </header>

      <div class="body">
        <img class="logo" :src="logoUrl" :alt="info?.name ?? APP_NAME" />
        <h3 class="name">{{ info?.name ?? APP_NAME }}</h3>
        <p class="desc">免费开源的 LUT 管理与照片调色预览工作台</p>

        <dl class="meta">
          <div class="row">
            <dt>版本</dt>
            <dd class="mono">{{ info?.version ?? '—' }}</dd>
          </div>
          <div class="row">
            <dt>作者</dt>
            <dd>{{ info?.author ?? '—' }}</dd>
          </div>
        </dl>

        <button class="releases" @click="openReleases">查看更新日志</button>
        <p class="copyright">Copyright © 2026 {{ info?.author ?? '' }}</p>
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
  z-index: 175;
}
.dialog {
  width: 340px;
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
  padding: 26px 24px 20px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}
.logo {
  width: 76px;
  height: 76px;
  border-radius: 17px;
  box-shadow: 0 0 0 1px var(--line);
}
.name {
  margin-top: 14px;
  font-size: 19px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: var(--text);
}
.desc {
  margin-top: 5px;
  font-size: 12px;
  color: var(--text-dim-2);
}
.meta {
  width: 100%;
  margin-top: 20px;
  border-top: 1px solid var(--line-soft);
}
.meta .row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 2px;
  border-bottom: 1px solid var(--line-soft);
}
.meta dt {
  font-size: 12px;
  color: var(--text-dim);
}
.meta dd {
  font-size: 12px;
  color: var(--text);
}
.mono {
  font-family: Consolas, 'Courier New', monospace;
}
.releases {
  margin-top: 16px;
  font-size: 12px;
  color: var(--accent);
  padding: 2px 4px;
  border-radius: 4px;
}
.releases:hover {
  background: var(--accent-soft);
}
.copyright {
  margin-top: 14px;
  font-size: 10.5px;
  color: var(--text-dim-2);
}
</style>
