<script setup lang="ts">
/** 统一的右上角关闭图标：全项目的弹窗都用它代替「关闭」文字按钮 */
defineEmits<{ close: [] }>()
</script>

<template>
  <button class="close-btn" title="关闭" aria-label="关闭" @click="$emit('close')">
    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
      <path
        d="M6 6l12 12M18 6 6 18"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
      />
    </svg>
  </button>
</template>

<style scoped>
.close-btn {
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-dim);
  transition: color 0.12s, background 0.12s;
}
.close-btn:hover {
  background: var(--panel-3);
  color: var(--text);
}
</style>
