<script setup lang="ts">
import { computed, ref } from 'vue'
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'

const emit = defineEmits<{ done: []; scan: [] }>()
const library = useLibraryStore()
const preview = usePreviewStore()

const photoRoots = computed(() => library.roots.filter((r) => r.kind === 'photo'))
const lutRoots = computed(() => library.roots.filter((r) => r.kind === 'lut'))
const busy = ref(false)
const errorMsg = ref('')

async function addRoot(kind: 'photo' | 'lut'): Promise<void> {
  errorMsg.value = ''
  const res = await window.lutelier.dir.pick(kind)
  if (!res.ok) {
    errorMsg.value = res.message
    return
  }
  if (res.data.length === 0) return
  busy.value = true
  try {
    await library.addRoot(res.data, kind)
    if (kind === 'photo') await library.buildPhotoTree()
    await preview.init()
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function start(): Promise<void> {
  if (photoRoots.value.length === 0 && lutRoots.value.length === 0) {
    errorMsg.value = '请至少添加一个照片目录或 LUT 目录'
    return
  }
  emit('scan')
  emit('done')
}

function shortPath(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts.length <= 2 ? p : '…\\' + parts.slice(-1).join('')
}
</script>

<template>
  <div class="overlay">
    <div class="box">
      <div class="logo">LUTelier</div>
      <div class="lead">接入照片库和 LUT 收藏，开始整理、对比与导出。</div>

      <div class="step" :class="{ done: photoRoots.length > 0 }">
        <div class="num">{{ photoRoots.length > 0 ? '✓' : '1' }}</div>
        <div class="content">
          <div class="title">照片目录</div>
          <div class="desc">支持本地文件夹与 SMB 共享（使用系统凭据）</div>
          <div class="paths">
            <span v-for="r in photoRoots" :key="r.id" class="path mono" :title="r.path">
              {{ shortPath(r.path) }}
            </span>
            <button class="btn" :disabled="busy" @click="addRoot('photo')">+ 添加</button>
          </div>
        </div>
      </div>

      <div class="step" :class="{ done: lutRoots.length > 0 }">
        <div class="num">{{ lutRoots.length > 0 ? '✓' : '2' }}</div>
        <div class="content">
          <div class="title">LUT 目录</div>
          <div class="desc">引用磁盘上的 LUT 文件夹，不复制也不修改你的文件</div>
          <div class="paths">
            <span v-for="r in lutRoots" :key="r.id" class="path mono" :title="r.path">
              {{ shortPath(r.path) }}
            </span>
            <button class="btn" :disabled="busy" @click="addRoot('lut')">+ 添加</button>
          </div>
        </div>
      </div>

      <div v-if="errorMsg" class="error">{{ errorMsg }}</div>

      <div class="foot">
        <button class="btn primary start" :disabled="busy" @click="start">开始使用</button>
        <button class="btn ghost" @click="emit('done')">稍后设置</button>
        <span class="spacer" />
        <button class="btn ghost" @click="emit('done')">跳过引导</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: var(--bg);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 250;
}
.box {
  width: 580px;
  padding: 34px 36px;
}
.logo {
  font-size: 22px;
  font-weight: 700;
  margin-bottom: 6px;
}
.lead {
  color: var(--text-dim);
  font-size: 12.5px;
  margin-bottom: 26px;
}
.step {
  display: flex;
  gap: 14px;
  padding: 15px 0;
  border-bottom: 1px dashed var(--line);
}
.num {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 1px solid var(--line);
  color: var(--text-dim-2);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11.5px;
  flex: none;
}
.step.done .num {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.content {
  flex: 1;
  min-width: 0;
}
.title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 3px;
}
.desc {
  font-size: 11.5px;
  color: var(--text-dim-2);
  margin-bottom: 9px;
}
.paths {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.path {
  border: 1px solid var(--line);
  background: var(--panel-2);
  border-radius: 4px;
  padding: 3px 10px;
  font-size: 11.5px;
  color: var(--text-dim);
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.error {
  margin-top: 12px;
  color: var(--danger);
  font-size: 12px;
}
.foot {
  margin-top: 26px;
  display: flex;
  align-items: center;
  gap: 12px;
}
.start {
  padding: 6px 20px;
}
.spacer {
  flex: 1;
}
</style>
