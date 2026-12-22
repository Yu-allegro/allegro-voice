<script setup lang="ts">
import { computed } from 'vue'
import { ImagePlus, RotateCcw, SlidersHorizontal } from 'lucide-vue-next'
import { frames, type FrameId } from './lib/frames'
import type { BackgroundPreset, CostumeItem, PreparedEntry, VoiceEntry } from './lib/types'
const props = defineProps<{ lock: boolean; entry?: VoiceEntry; item?: PreparedEntry; loading: boolean; costumes: CostumeItem[]; bg: BackgroundPreset }>()
const emit = defineEmits<{ reset: []; background: [preset: BackgroundPreset]; costume: [bundle: string] }>()
const preset = defineModel<FrameId>('preset', { required: true })
const showBubble = defineModel<boolean>('showBubble', { required: true })
const bubble = defineModel<string>('bubble', { required: true })
const defaultCostumeLabel = computed(() => {
  const bundle = props.entry?.modelBundleName
  const matched = bundle ? props.costumes.find((c) => c.bundleName === bundle) : undefined
  return matched ? `默认 · ${matched.label}` : '默认服装'
})
const backgrounds = [
  ['archive', '角色档案'],
  ['home', '主界面'],
  ['transparent', '透明'],
  ['green', '绿幕'],
  ['blue', '蓝幕'],
  ['custom', '自定义'],
] as const
</script>
<template>
  <fieldset :disabled="lock">
    <div class="line">
      <SlidersHorizontal />
      <h2>画面</h2>
      <span class="spacer" /><button title="重置构图" @click="emit('reset')"><RotateCcw /></button>
    </div>
    <label
      >画幅<select v-model="preset">
        <option v-for="f in frames" :key="f.id" :value="f.id">{{ f.name }}</option>
      </select></label
    >
    <label
      >服装<select
        :value="item?.modelBundle || entry?.modelBundleName"
        :disabled="!entry || loading"
        @change="emit('costume', ($event.target as HTMLSelectElement).value)"
      >
        <option :value="entry?.modelBundleName">{{ defaultCostumeLabel }}</option>
        <option
          v-for="c in costumes.filter((c) => c.bundleName !== entry?.modelBundleName)"
          :key="c.bundleName"
          :value="c.bundleName"
        >
          {{ c.label }}
        </option>
      </select></label
    >
    <div class="label">背景</div>
    <div class="swatches">
      <button
        v-for="[id, label] in backgrounds"
        :key="id"
        :class="{ active: bg === id }"
        @click="emit('background', id)"
      >
        <ImagePlus v-if="id === 'custom'" /><i v-else :class="id" />{{ label }}
      </button>
    </div>
    <label class="check"
      ><input type="checkbox" v-model="showBubble" />显示对话气泡 <span class="spacer" /><button
        title="恢复原文"
        :disabled="!entry"
        @click="bubble = entry?.serif || ''"
      >
        <RotateCcw /></button
    ></label>
    <textarea
      v-if="showBubble"
      v-model="bubble"
      :disabled="!entry"
      aria-label="编辑台词"
      placeholder="在这里编辑当前台词"
      rows="3"
    />
  </fieldset>
</template>
