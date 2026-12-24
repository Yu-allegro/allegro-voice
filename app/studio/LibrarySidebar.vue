<script setup lang="ts">
import { computed, ref, watch, onUnmounted } from 'vue'
import { LibraryBig, Heart, Search, X, Music2, SlidersHorizontal, Snowflake, Sun, Leaf, Flower2, Sparkles } from 'lucide-vue-next'
import type { VoiceGroup, VoiceEntry, CatalogData } from './lib/types'
import {
  UNIT_OPTIONS, countGroupEntryMatches, extractCharacterOptions, groupMatches,
  searchFlatEntries, tokenizeQuery, type CatalogSearchIndex, type SearchFilters,
} from './lib/search'
import { characterAvatarUrl } from './theme'
import { Highlight } from './Highlight'

const props = defineProps<{
  data?: CatalogData; group?: VoiceGroup; index: CatalogSearchIndex
  activeEntryId?: number; lock: boolean; syncing: boolean
}>()
const emit = defineEmits<{ choose: [group: VoiceGroup]; chooseEntry: [group: VoiceGroup, entry: VoiceEntry]; nextMatch: [] }>()

const q = defineModel<string>('q', { required: true })
const tab = defineModel<'birthdayGroups' | 'otherGroups'>('tab', { required: true })
const favOnly = defineModel<boolean>('favOnly', { required: true })
const characterId = defineModel<number | null>('characterId', { default: null })
const unit = defineModel<string | null>('unit', { default: null })

const input = ref(q.value)
let timer: ReturnType<typeof setTimeout> | undefined
const flushQuery = (v = input.value) => { clearTimeout(timer); input.value = q.value = v }
const updateQuery = (v: string) => {
  input.value = v; clearTimeout(timer)
  if (!v) flushQuery('')
  else timer = setTimeout(() => flushQuery(), 80)
}
watch(q, v => { if (v !== input.value) flushQuery(v) })
onUnmounted(() => clearTimeout(timer))
const submitQuery = (e: KeyboardEvent) => { if (!e.isComposing) { flushQuery(); emit('nextMatch') } }

const list = ref<HTMLDivElement>(), searchInput = ref<HTMLInputElement>()
const showFilters = ref(false), viewMode = ref<'groups' | 'entries'>('groups')
defineExpose({ focusSearch() { searchInput.value?.focus(); searchInput.value?.select() } })

const favorites = ref((() => {
  try {
    const keys: unknown = JSON.parse(localStorage.voiceStars || '[]')
    if (Array.isArray(keys)) return new Set(keys.filter((k): k is string => typeof k === 'string'))
  } catch { /* keep stored value intact */ }
  return new Set<string>()
})())
function star(g: VoiceGroup) {
  favorites.value.has(g.key) ? favorites.value.delete(g.key) : favorites.value.add(g.key)
  localStorage.voiceStars = JSON.stringify([...favorites.value])
}

const tokens = computed(() => tokenizeQuery(q.value))
const filters = computed<SearchFilters>(() => ({ characterId: characterId.value, unit: unit.value }))
const activeFilterCount = computed(() => Number(characterId.value !== null) + Number(unit.value !== null))
const hasQueryOrFilter = computed(() => tokens.value.length > 0 || activeFilterCount.value > 0 || favOnly.value)
watch(hasQueryOrFilter, active => { if (!active) viewMode.value = 'groups' })

const characterOptions = computed(() => extractCharacterOptions(props.data))
const selectedCharLabel = computed(() => characterOptions.value.find(c => c.id === characterId.value)?.label ?? '')
const selectedUnitLabel = computed(() => UNIT_OPTIONS.find(u => u.id === unit.value)?.label ?? '')

const filterGroups = (source?: VoiceGroup[]) => (source || []).filter(
  g => (!favOnly.value || favorites.value.has(g.key)) && groupMatches(props.index, g, tokens.value, filters.value),
)
const birthdayGroups = computed(() => filterGroups(props.data?.birthdayGroups))
const otherGroups = computed(() => filterGroups(props.data?.otherGroups))
const groups = computed(() => (tab.value === 'birthdayGroups' ? birthdayGroups.value : otherGroups.value))
const flatHits = computed(() =>
  hasQueryOrFilter.value ? searchFlatEntries(props.index, groups.value, tab.value, tokens.value, filters.value) : [],
)
const visibleFlatHits = computed(() => flatHits.value.slice(0, 200))
const groupHitCounts = computed(() => {
  const counts = new Map<string, number>()
  if (tokens.value.length) for (const g of groups.value) counts.set(g.key, countGroupEntryMatches(props.index, g, tokens.value, filters.value))
  return counts
})

const failedAvatars = ref(new Set<number>())
const avatarFor = (id: number) => (failedAvatars.value.has(id) ? null : characterAvatarUrl(id))
function onAvatarError(id: number) {
  if (failedAvatars.value.has(id)) return
  failedAvatars.value = new Set(failedAvatars.value).add(id)
}
function groupIcon(g: VoiceGroup) {
  if (g.key.includes('winter') || g.key.includes('christmas')) return Snowflake
  if (g.key.includes('spring') || g.key.includes('hinamatsuri')) return Flower2
  if (g.key.includes('summer')) return Sun
  if (g.key.includes('autumn')) return Leaf
  if (g.key.startsWith('holiday_') || g.key.startsWith('special_')) return Sparkles
  return Music2
}
const changeTab = (k: typeof tab.value) => { tab.value = k; if (list.value) list.value.scrollTop = 0 }
const resetAll = () => { flushQuery(''); characterId.value = null; unit.value = null; favOnly.value = false }
</script>
<template>
  <aside class="library">
    <div class="line">
      <LibraryBig /><h2>语音库</h2><span class="spacer" />
      <button type="button" title="按角色或团体筛选" aria-label="按角色或团体筛选" :aria-pressed="showFilters" :aria-expanded="showFilters" :class="['filter-btn', { on: showFilters || activeFilterCount > 0 }]" @click="showFilters = !showFilters">
        <SlidersHorizontal /><span v-if="activeFilterCount" class="filter-dot" aria-hidden="true" />
      </button>
      <button type="button" title="只看收藏" aria-label="只看收藏" :aria-pressed="favOnly" :class="{ on: favOnly }" @click="favOnly = !favOnly">
        <Heart :fill="favOnly ? 'currentColor' : 'none'" />
      </button>
    </div>
    <label class="search">
      <Search /><input ref="searchInput" aria-label="搜索角色、台词、别名或编号" :value="input" placeholder="搜索角色、台词、别名或编号"
        @input="updateQuery(($event.target as HTMLInputElement).value)"
        @keydown.enter.prevent="submitQuery"
        @keydown.escape.stop="input ? flushQuery('') : searchInput?.blur()" />
      <kbd v-if="!input" class="kbd" aria-hidden="true">Ctrl F</kbd>
      <button type="button" v-else title="清除搜索" aria-label="清除搜索" @click="flushQuery('')"><X /></button>
    </label>
    <div v-if="showFilters" class="filters">
      <select v-model="characterId" aria-label="按角色筛选">
        <option :value="null">全部角色</option>
        <option v-for="c in characterOptions" :key="c.id" :value="c.id">{{ c.label }}</option>
      </select>
      <select v-model="unit" aria-label="按团体筛选">
        <option :value="null">全部团体</option>
        <option v-for="u in UNIT_OPTIONS" :key="u.id" :value="u.id">{{ u.label }}</option>
      </select>
      <button v-if="activeFilterCount" class="filter-reset" @click="characterId = null; unit = null">重置筛选</button>
    </div>
    <div v-else-if="activeFilterCount" class="active-filters">
      <button v-if="characterId !== null" type="button" class="filter-chip" :aria-label="'移除角色筛选：' + selectedCharLabel" @click="characterId = null">{{ selectedCharLabel }}<X /></button>
      <button v-if="unit !== null" type="button" class="filter-chip" :aria-label="'移除团体筛选：' + selectedUnitLabel" @click="unit = null">{{ selectedUnitLabel }}<X /></button>
    </div>
    <div class="switch" role="group" aria-label="语音分类">
      <button type="button" :aria-pressed="tab === 'birthdayGroups'" @click="changeTab('birthdayGroups')">
        生日 / 纪念<span v-if="hasQueryOrFilter" class="tab-badge">{{ birthdayGroups.length }}</span>
      </button>
      <button type="button" :aria-pressed="tab === 'otherGroups'" @click="changeTab('otherGroups')">
        日常 / 季节<span v-if="hasQueryOrFilter" class="tab-badge">{{ otherGroups.length }}</span>
      </button>
    </div>
    <div v-if="hasQueryOrFilter" class="view-switch" role="group" aria-label="搜索结果视图">
      <button :aria-pressed="viewMode === 'groups'" @click="viewMode = 'groups'">按分组 ({{ groups.length }})</button>
      <button :aria-pressed="viewMode === 'entries'" @click="viewMode = 'entries'">
        按台词<span v-if="viewMode === 'entries'"> ({{ flatHits.length }})</span>
      </button>
    </div>
    <div ref="list" class="groups scroll">
      <template v-if="viewMode === 'groups' || !hasQueryOrFilter">
        <div v-for="g in groups" :key="g.key"
          v-memo="[g, g.key === group?.key, favorites.has(g.key), lock, failedAvatars.has(g.targetCharacterId), q, groupHitCounts.get(g.key) ?? 0]"
          :style="{ '--tint': g.accentColor }" :class="['group', { selected: g.key === group?.key }]">
          <button :disabled="lock" :title="g.title" @click="emit('choose', g)">
            <span :class="['disc', { avatar: Boolean(avatarFor(g.targetCharacterId)) }]" aria-hidden="true">
              <img v-if="avatarFor(g.targetCharacterId)" :src="avatarFor(g.targetCharacterId)!" alt="" loading="lazy" decoding="async" draggable="false" @error="onAvatarError(g.targetCharacterId)" />
              <component :is="groupIcon(g)" v-else />
            </span>
            <span class="grouptext">
              <b><Highlight :text="g.title" :tokens="tokens" /></b>
              <small>{{ tokens.length && (groupHitCounts.get(g.key) ?? 0) > 0 ? `命中 ${groupHitCounts.get(g.key)} / ${g.entries.length} 条` : `${g.entries.length} 条语音` }}</small>
            </span>
          </button>
          <button type="button" :class="{ saved: favorites.has(g.key) }" :aria-label="'收藏分组：' + g.title"
            :aria-pressed="favorites.has(g.key)" :title="favorites.has(g.key) ? '取消收藏分组' : '收藏分组'" @click="star(g)">
            <Heart :fill="favorites.has(g.key) ? 'currentColor' : 'none'" />
          </button>
        </div>
        <div v-if="!groups.length" class="hint takes-empty">
          <span>{{ syncing ? '正在读取语音库…' : !data?.status.ready ? '同步数据后，语音会按分组显示在这里。' : favOnly ? '暂无匹配的收藏' : '没有匹配的语音分组' }}</span>
          <button v-if="hasQueryOrFilter && !syncing" class="chip-btn" @click="resetAll">重置搜索和筛选</button>
        </div>
      </template>
      <template v-else>
        <button v-for="hit in visibleFlatHits" :key="hit.entry.id"
          v-memo="[hit.entry, hit.group.key, hit.entry.id === activeEntryId && hit.group.key === group?.key, lock, failedAvatars.has(hit.entry.characterId), q]"
          :style="{ '--tint': hit.entry.accentColor }"
          :class="['hit-item', { selected: hit.entry.id === activeEntryId && hit.group.key === group?.key }]"
          :disabled="lock" :title="`${hit.group.title} · ${hit.entry.speakerLabel}\n${hit.entry.serif}`"
          @click="emit('chooseEntry', hit.group, hit.entry)">
          <span :class="['disc', 'mini', { avatar: Boolean(avatarFor(hit.entry.characterId)) }]" aria-hidden="true">
            <img v-if="avatarFor(hit.entry.characterId)" :src="avatarFor(hit.entry.characterId)!" alt="" loading="lazy" decoding="async" draggable="false" @error="onAvatarError(hit.entry.characterId)" />
            <Music2 v-else />
          </span>
          <span class="hit-body">
            <span class="hit-head">
              <b class="truncate"><Highlight :text="hit.entry.speakerLabel" :tokens="tokens" /></b>
              <small class="truncate">{{ hit.group.title }}</small>
            </span>
            <span class="hit-snippet" lang="ja"><Highlight :text="hit.entry.serif.replace(/\r?\n/g, ' ')" :tokens="tokens" /></span>
          </span>
        </button>
        <div v-if="!flatHits.length" class="hint takes-empty">
          <span>{{ syncing ? '正在读取语音库…' : '当前标签下没有匹配的台词' }}</span>
          <button v-if="!syncing" class="chip-btn" @click="resetAll">重置搜索和筛选</button>
        </div>
        <p v-else-if="flatHits.length > 200" class="hint compact">已显示前 200 条命中，可补充关键词缩小范围</p>
      </template>
    </div>
    <footer>
      {{ viewMode === 'entries' && hasQueryOrFilter ? `${flatHits.length} 条命中` : `${groups.length} 个分组` }}
      <span class="spacer" />{{ data?.status.dataVersion || '尚未同步' }}
    </footer>
  </aside>
</template>
