<script setup lang="ts">
import { computed } from 'vue'
import { Play, Pause, SkipBack, SkipForward, Repeat2 } from 'lucide-vue-next'
import type { LipSyncData } from '../src/lib/types'
const props = defineProps<{
  lip?: LipSyncData
  playing: boolean
  time: number
  total: number
  loop: boolean
  disabled: boolean
}>()
const emit = defineEmits<{
  toggle: []
  skip: [step: number]
  seek: [time: number]
  loop: []
  begin: []
  end: []
}>()
const levels = computed(() => {
  const a = props.lip?.rms || [],
    n = 180
  return Array.from({ length: n }, (_, i) => {
    const scale = (props.total * (props.lip?.fps || 60)) / n
    return Math.max(0.04, ...a.slice(Math.floor(i * scale), Math.ceil((i + 1) * scale)))
  })
})
const clock = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`
</script>
<template>
  <div class="transport">
    <button title="上一条" :disabled="disabled" @click="emit('skip', -1)"><SkipBack /></button>
    <button class="round play" title="播放或暂停（空格）" :disabled="disabled" @click="emit('toggle')">
      <Pause v-if="playing" /><Play v-else />
    </button>
    <button title="下一条" :disabled="disabled" @click="emit('skip', 1)"><SkipForward /></button>
    <time>{{ clock(time) }}</time>
    <div class="wave" :style="{ '--position': (time / total) * 100 + '%' }">
      <i
        v-for="(v, i) in levels"
        :key="i"
        :style="{ height: Math.max(2, v * 30) + 'px' }"
        :class="{ past: i / levels.length <= time / total }"
      />
      <input
        type="range"
        aria-label="播放位置"
        :disabled="disabled"
        :value="time"
        min="0"
        :max="total"
        step="0.01"
        @pointerdown="emit('begin')"
        @input="emit('seek', Number(($event.target as HTMLInputElement).value))"
        @pointerup="emit('end')"
        @pointercancel="emit('end')"
        @keyup="emit('end')"
      />
    </div>
    <time>{{ clock(total) }}</time><button
      :class="{ on: loop }"
      :aria-pressed="loop"
      title="单条循环"
      @click="emit('loop')"
    >
      <Repeat2 />
    </button>
  </div>
</template>
