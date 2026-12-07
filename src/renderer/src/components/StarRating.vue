<script setup lang="ts">
import { ref } from 'vue'

const props = defineProps<{
  /** 0–5 星，0 表示未评分 */
  modelValue: number
  /** 只展示、不可交互（无效/缺失的 LUT） */
  disabled?: boolean
  /** 星星字号（px），默认 11 */
  size?: number
}>()

const emit = defineEmits<{ 'update:modelValue': [value: number] }>()

/** 悬停预览：鼠标移到第 N 颗时临时显示 N 星 */
const hover = ref(0)

function filled(star: number): boolean {
  return star <= (hover.value || props.modelValue)
}

function pick(star: number): void {
  if (props.disabled) return
  // 再点当前星级即清除为 0
  emit('update:modelValue', star === props.modelValue ? 0 : star)
}
</script>

<template>
  <span
    class="stars"
    :class="{ disabled }"
    role="group"
    :aria-label="`评分：${modelValue} 星`"
    :style="{ '--star-size': `${size ?? 11}px` }"
    @click.stop
    @dblclick.stop
  >
    <button
      v-for="s in 5"
      :key="s"
      type="button"
      class="star"
      :class="{ on: filled(s) }"
      :disabled="disabled"
      :aria-label="`${s} 星`"
      :aria-pressed="modelValue === s"
      :title="`${s} 星（再次点击清除）`"
      @mouseenter="hover = s"
      @mouseleave="hover = 0"
      @click.stop="pick(s)"
    >
      {{ filled(s) ? '★' : '☆' }}
    </button>
  </span>
</template>

<style scoped>
.stars {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex: none;
  line-height: 1;
}
.stars.disabled {
  opacity: 0.45;
}
.star {
  width: var(--star-size);
  height: var(--star-size);
  padding: 0;
  border: none;
  background: none;
  font-size: var(--star-size);
  line-height: 1;
  color: var(--text-dim-2);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: color 0.1s;
}
.star:hover:not(:disabled) {
  color: var(--accent);
}
.star.on {
  color: var(--accent);
}
.star:disabled {
  cursor: default;
}
</style>
