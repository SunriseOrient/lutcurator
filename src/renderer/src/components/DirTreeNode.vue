<script setup lang="ts">
import { useLibraryStore } from '../stores/library'
import { usePreviewStore } from '../stores/preview'

export interface TreeNode {
  path: string
  name: string
  photoCount: number
  hasChildren: boolean
  expanded: boolean
  loaded: boolean
  children: TreeNode[]
  photos: Array<{ id: number; name: string; path: string }>
  photoTotal: number
}

const props = defineProps<{
  node: TreeNode
  depth: number
  /** 仅根节点有值，用于在行尾显示移除按钮 */
  rootId?: number
}>()

const emit = defineEmits<{ remove: [rootId: number] }>()

const library = useLibraryStore()
const preview = usePreviewStore()

async function toggle(): Promise<void> {
  await library.toggleDir(props.node)
  if (props.node.expanded) await library.openDir(props.node.path)
}

async function pickPhoto(id: number): Promise<void> {
  preview.setBasePhoto(id)
  if (preview.mode !== 'lut') preview.setMode('lut')
}

function onRemove(e: MouseEvent): void {
  e.stopPropagation()
  if (props.rootId != null) emit('remove', props.rootId)
}
</script>

<template>
  <div class="node">
    <div
      class="row"
      :class="{ current: library.currentDir === node.path, root: depth === 0 }"
      :style="{ paddingLeft: 8 + depth * 14 + 'px' }"
      @click="toggle"
    >
      <span class="caret" :class="{ open: node.expanded }">▶</span>
      <span class="label">{{ node.name }}</span>
      <button
        v-if="rootId != null"
        class="remove"
        title="移除该根目录"
        @click="onRemove"
      >
        ✕
      </button>
    </div>

    <template v-if="node.expanded">
      <DirTreeNode
        v-for="child in node.children"
        :key="child.path"
        :node="child"
        :depth="depth + 1"
      />
      <div
        v-for="photo in node.photos"
        :key="photo.id"
        class="row file"
        :class="{ active: preview.basePhotoId === photo.id }"
        :style="{ paddingLeft: 8 + (depth + 1) * 14 + 16 + 'px' }"
        @click="pickPhoto(photo.id)"
      >
        <span class="label">{{ photo.name }}</span>
      </div>
      <div
        v-if="node.photoTotal > node.photos.length"
        class="row empty"
        :style="{ paddingLeft: 8 + (depth + 1) * 14 + 16 + 'px' }"
      >
        还有 {{ node.photoTotal - node.photos.length }} 张照片，请在网格中查看
      </div>
      <div
        v-if="node.photos.length === 0 && node.children.length === 0"
        class="row empty"
        :style="{ paddingLeft: 8 + (depth + 1) * 14 + 16 + 'px' }"
      >
        空目录
      </div>
    </template>
  </div>
</template>

<style scoped>
.node {
  min-width: 0;
}
.row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 12px;
  color: var(--text-dim);
  cursor: pointer;
  min-width: 0;
}
.row:hover {
  background: var(--panel-3);
  color: var(--text);
}
.row.current {
  color: var(--text);
  background: var(--panel-2);
}
.row.root {
  font-weight: 600;
}
.row.file {
  color: var(--text-dim);
  /* 展开的大目录里，屏幕外的行跳过布局与绘制（Chromium 支持） */
  content-visibility: auto;
  contain-intrinsic-size: auto 26px;
}
.row.file:hover {
  color: var(--text);
}
.row.file.active {
  color: var(--accent);
  background: var(--accent-soft);
  font-weight: 600;
}
.row.empty {
  color: var(--text-dim-2);
  font-style: italic;
  cursor: default;
}
.row.empty:hover {
  background: none;
  color: var(--text-dim-2);
}
.caret {
  width: 9px;
  flex: none;
  font-size: 8px;
  opacity: 0.7;
  transition: transform 0.12s;
}
.caret.open {
  transform: rotate(90deg);
}
.label {
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.remove {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 3px;
  font-size: 10px;
  line-height: 1;
  color: var(--text-dim-2);
  opacity: 0.5;
  transition: opacity 0.1s, color 0.1s, background 0.1s;
}
.row:hover .remove {
  opacity: 1;
}
.remove:hover {
  color: var(--danger);
  background: var(--panel-2);
}
</style>
