<script setup lang="ts">
import { computed, ref } from 'vue'
import { LibraryBig, Heart, Search, X, Music2 } from 'lucide-vue-next'
import type { VoiceGroup, CatalogData } from './lib/types'
const props = defineProps<{ data?: CatalogData; group?: VoiceGroup; lock: boolean; syncing: boolean }>()
const emit = defineEmits<{ choose: [group: VoiceGroup] }>()
const q = defineModel<string>('q', { required: true })
const tab = defineModel<'birthdayGroups' | 'otherGroups'>('tab', { required: true })
const favOnly = defineModel<boolean>('favOnly', { required: true })
const list = ref<HTMLDivElement>()
function savedFavorites(): Set<string> {
  try {
    const keys: unknown = JSON.parse(localStorage.voiceStars || '[]')
    if (Array.isArray(keys)) return new Set(keys.filter((key) => typeof key === 'string'))
  } catch { /* Keep the stored value intact until the user edits favorites. */ }
  return new Set()
}
const favorites = ref(savedFavorites())
function star(g: VoiceGroup) {
  const set = favorites.value
  if (set.has(g.key)) set.delete(g.key)
  else set.add(g.key)
  localStorage.voiceStars = JSON.stringify([...set])
}
const groups = computed(() => {
  let s = q.value.toLowerCase().trim()
  return (props.data?.[tab.value] || []).filter(
    (g) =>
      (!favOnly.value || favorites.value.has(g.key)) &&
      (!s ||
        g.title.toLowerCase().includes(s) ||
        g.entries.some((e) => (e.speakerLabel + e.serif + e.voice + e.id).toLowerCase().includes(s))),
  )
})
function changeTab(key: typeof tab.value) {
  tab.value = key
  q.value = ''
  if (list.value) list.value.scrollTop = 0
}
</script>
<template>
  <aside class="library">
    <div class="line">
      <LibraryBig />
      <h2>语音库</h2>
      <span class="spacer" /><button title="只看收藏" :class="{ on: favOnly }" @click="favOnly = !favOnly">
        <Heart :fill="favOnly ? 'currentColor' : 'none'" />
      </button>
    </div>
    <label class="search"
      ><Search /><input v-model.trim="q" placeholder="搜索角色、台词或编号" /><button
        v-if="q"
        @click="q = ''"
        title="清除搜索"
      >
        <X /></button
    ></label>
    <div class="switch">
      <button :aria-pressed="tab === 'birthdayGroups'" @click="changeTab('birthdayGroups')">
        生日 / 纪念</button
      ><button :aria-pressed="tab === 'otherGroups'" @click="changeTab('otherGroups')">
        日常 / 季节
      </button>
    </div>
    <div ref="list" class="groups scroll">
      <div
        v-for="g in groups"
        :key="g.key"
        v-memo="[g, g.key === group?.key, favorites.has(g.key), lock]"
        :style="{ '--tint': g.accentColor }"
        :class="['group', { selected: g.key === group?.key }]"
      >
        <button :disabled="lock" @click="emit('choose', g)" :title="g.title">
          <span class="disc"><Music2 /></span
          ><span class="grouptext"
            ><b>{{ g.title }}</b
            ><small>{{ g.entries.length }} 条语音</small></span
          >
        </button>
        <button :class="{ saved: favorites.has(g.key) }" title="收藏分组" @click="star(g)">
          <Heart :fill="favorites.has(g.key) ? 'currentColor' : 'none'" />
        </button>
      </div>
      <p v-if="!groups.length" class="hint">
        {{
          syncing
            ? '正在读取语音库…'
            : !data?.status.ready
              ? '同步数据后，语音会按分组显示在这里。'
              : favOnly
                ? '暂无匹配的收藏'
                : '没有匹配的语音'
        }}
      </p>
    </div>
    <footer>
      {{ groups.length }} 个分组 <span class="spacer" />{{ data?.status.dataVersion || '尚未同步' }}
    </footer>
  </aside>
</template>
