<script setup lang="ts">
import { computed, ref, watch, onUnmounted } from 'vue'
import { LibraryBig, Heart, Search, X, Music2, SlidersHorizontal, Snowflake, Sun, Leaf, Flower2, Sparkles } from 'lucide-vue-next'
import type { VoiceGroup, VoiceEntry, CatalogData } from './lib/types'
import {
  UNIT_OPTIONS,
  countGroupEntryMatches,
  extractCharacterOptions,
  groupMatches,
  highlightSegments,
  searchFlatEntries,
  tokenizeQuery,
  type CatalogSearchIndex,
  type SearchFilters,
} from './lib/search'
import { characterAvatarUrl } from './theme'

const props = defineProps<{
  data?: CatalogData
  group?: VoiceGroup
  index: CatalogSearchIndex
  activeEntryId?: number
  lock: boolean
  syncing: boolean
}>()

const emit = defineEmits<{
  choose: [group: VoiceGroup]
  chooseEntry: [group: VoiceGroup, entry: VoiceEntry]
  nextMatch: []
}>()

const q = defineModel<string>('q', { required: true })
const input = ref(q.value)
let timer: ReturnType<typeof setTimeout> | undefined
function flushQuery(value = input.value) {
  clearTimeout(timer)
  input.value = q.value = value
}
function updateQuery(value: string) {
  input.value = value
  clearTimeout(timer)
  if (!value) flushQuery('')
  else timer = setTimeout(() => flushQuery(), 80)
}
watch(q, value => {
  if (value !== input.value) flushQuery(value)
})
onUnmounted(() => clearTimeout(timer))
function submitQuery(event: KeyboardEvent) {
  if (event.isComposing) return
  flushQuery()
  emit('nextMatch')
}
const tab = defineModel<'birthdayGroups' | 'otherGroups'>('tab', { required: true })
const favOnly = defineModel<boolean>('favOnly', { required: true })
const characterId = defineModel<number | null>('characterId', { default: null })
const unit = defineModel<string | null>('unit', { default: null })

const list = ref<HTMLDivElement>()
const searchInput = ref<HTMLInputElement>()
const showFilters = ref(false)
const viewMode = ref<'groups' | 'entries'>('groups')

defineExpose({
  focusSearch() {
    searchInput.value?.focus()
    searchInput.value?.select()
  },
})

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

const tokens = computed(() => tokenizeQuery(q.value))
const filters = computed<SearchFilters>(() => ({
  characterId: characterId.value,
  unit: unit.value,
}))
const activeFilterCount = computed(
  () => (characterId.value !== null ? 1 : 0) + (unit.value !== null ? 1 : 0),
)
const hasQueryOrFilter = computed(
  () => tokens.value.length > 0 || activeFilterCount.value > 0 || favOnly.value,
)
watch(hasQueryOrFilter, (active) => {
  if (!active) viewMode.value = 'groups'
})

const characterOptions = computed(() => extractCharacterOptions(props.data))
const selectedCharacterLabel = computed(
  () => characterOptions.value.find((c) => c.id === characterId.value)?.label ?? '',
)
const selectedUnitLabel = computed(
  () => UNIT_OPTIONS.find((u) => u.id === unit.value)?.label ?? '',
)

function filterGroups(source: VoiceGroup[] | undefined) {
  return (source || []).filter(
    (g) =>
      (!favOnly.value || favorites.value.has(g.key)) &&
      groupMatches(props.index, g, tokens.value, filters.value),
  )
}

const birthdayGroups = computed(() => filterGroups(props.data?.birthdayGroups))
const otherGroups = computed(() => filterGroups(props.data?.otherGroups))
const groups = computed(() => (tab.value === 'birthdayGroups' ? birthdayGroups.value : otherGroups.value))

const flatHits = computed(() =>
  hasQueryOrFilter.value
    ? searchFlatEntries(props.index, groups.value, tab.value, tokens.value, filters.value)
    : [],
)
const visibleFlatHits = computed(() => flatHits.value.slice(0, 200))

const groupHitCounts = computed(() => {
  const counts = new Map<string, number>()
  if (tokens.value.length) {
    for (const g of groups.value) counts.set(g.key, countGroupEntryMatches(props.index, g, tokens.value, filters.value))
  }
  return counts
})

const failedAvatars = ref(new Set<number>())
function avatarForId(id: number): string | null {
  if (failedAvatars.value.has(id)) return null
  return characterAvatarUrl(id)
}
function onAvatarError(id: number) {
  if (failedAvatars.value.has(id)) return
  const next = new Set(failedAvatars.value)
  next.add(id)
  failedAvatars.value = next
}

function groupIcon(g: VoiceGroup) {
  if (g.key.includes('winter') || g.key.includes('christmas')) return Snowflake
  if (g.key.includes('spring') || g.key.includes('hinamatsuri')) return Flower2
  if (g.key.includes('summer')) return Sun
  if (g.key.includes('autumn')) return Leaf
  if (g.key.startsWith('holiday_') || g.key.startsWith('special_')) return Sparkles
  return Music2
}

function changeTab(key: typeof tab.value) {
  tab.value = key
  if (list.value) list.value.scrollTop = 0
}

function onSearchEsc() {
  if (input.value) flushQuery('')
  else searchInput.value?.blur()
}

function resetFilters() {
  characterId.value = null
  unit.value = null
}
</script>
<template>
  <aside class="library">
    <div class="line">
      <LibraryBig />
      <h2>语音库</h2>
      <span class="spacer" /><button
        title="按角色或团体筛选"
        :class="['filter-btn', { on: showFilters || activeFilterCount > 0 }]"
        @click="showFilters = !showFilters"
      >
        <SlidersHorizontal /><span v-if="activeFilterCount" class="filter-dot" aria-hidden="true" /></button
      ><button title="只看收藏" :class="{ on: favOnly }" @click="favOnly = !favOnly">
        <Heart :fill="favOnly ? 'currentColor' : 'none'" />
      </button>
    </div>
    <label class="search"
      ><Search /><input
        ref="searchInput"
        :value="input" @input="updateQuery(($event.target as HTMLInputElement).value)"
        placeholder="搜索角色、台词、别名或编号"
        @keydown.enter.prevent="submitQuery"
        @keydown.escape.stop="onSearchEsc"
      /><kbd v-if="!input" class="kbd" aria-hidden="true">Ctrl F</kbd
      ><button v-if="input" @click="flushQuery('')" title="清除搜索">
        <X /></button
    ></label>
    <div v-if="showFilters" class="filters">
      <select v-model="characterId" aria-label="按角色筛选">
        <option :value="null">全部角色</option>
        <option v-for="c in characterOptions" :key="c.id" :value="c.id">{{ c.label }}</option>
      </select>
      <select v-model="unit" aria-label="按团体筛选">
        <option :value="null">全部团体</option>
        <option v-for="u in UNIT_OPTIONS" :key="u.id" :value="u.id">{{ u.label }}</option>
      </select>
      <button v-if="activeFilterCount" class="filter-reset" @click="resetFilters">重置筛选</button>
    </div>
    <div v-else-if="activeFilterCount" class="active-filters">
      <button v-if="characterId !== null" class="filter-chip" @click="characterId = null">
        {{ selectedCharacterLabel }}<X />
      </button>
      <button v-if="unit !== null" class="filter-chip" @click="unit = null">
        {{ selectedUnitLabel }}<X />
      </button>
    </div>
    <div class="switch">
      <button :aria-pressed="tab === 'birthdayGroups'" @click="changeTab('birthdayGroups')">
        生日 / 纪念<span v-if="hasQueryOrFilter" class="tab-badge">{{ birthdayGroups.length }}</span></button
      ><button :aria-pressed="tab === 'otherGroups'" @click="changeTab('otherGroups')">
        日常 / 季节<span v-if="hasQueryOrFilter" class="tab-badge">{{ otherGroups.length }}</span>
      </button>
    </div>
    <div v-if="hasQueryOrFilter" class="view-switch" role="group" aria-label="搜索结果视图">
      <button :aria-pressed="viewMode === 'groups'" @click="viewMode = 'groups'">
        按分组 ({{ groups.length }})
      </button>
      <button :aria-pressed="viewMode === 'entries'" @click="viewMode = 'entries'">
        按台词<span v-if="viewMode === 'entries'"> ({{ flatHits.length }})</span>
      </button>
    </div>
    <div ref="list" class="groups scroll">
      <template v-if="viewMode === 'groups' || !hasQueryOrFilter">
        <div
          v-for="g in groups"
          :key="g.key"
          v-memo="[
            g,
            g.key === group?.key,
            favorites.has(g.key),
            lock,
            failedAvatars.has(g.targetCharacterId),
            q,
            (groupHitCounts.get(g.key) ?? 0),
          ]"
          :style="{ '--tint': g.accentColor }"
          :class="['group', { selected: g.key === group?.key }]"
        >
          <button :disabled="lock" @click="emit('choose', g)" :title="g.title">
            <span :class="['disc', { avatar: Boolean(avatarForId(g.targetCharacterId)) }]" aria-hidden="true">
              <img
                v-if="avatarForId(g.targetCharacterId)"
                :src="avatarForId(g.targetCharacterId)!"
                alt=""
                loading="lazy"
                decoding="async"
                draggable="false"
                @error="onAvatarError(g.targetCharacterId)"
              />
              <component :is="groupIcon(g)" v-else />
            </span
            ><span class="grouptext"
              ><b>
                <template v-for="(seg, idx) in highlightSegments(g.title, tokens)" :key="idx">
                  <mark v-if="seg.hit">{{ seg.text }}</mark>
                  <template v-else>{{ seg.text }}</template>
                </template> </b
              ><small>{{
                tokens.length && (groupHitCounts.get(g.key) ?? 0) > 0
                  ? `命中 ${(groupHitCounts.get(g.key) ?? 0)} / ${g.entries.length} 条`
                  : `${g.entries.length} 条语音`
              }}</small></span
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
                  : '没有匹配的语音分组'
          }}
        </p>
      </template>
      <template v-else>
        <button
          v-for="hit in visibleFlatHits"
          :key="hit.entry.id"
          v-memo="[
            hit.entry,
            hit.group.key,
            hit.entry.id === activeEntryId && hit.group.key === group?.key,
            lock,
            failedAvatars.has(hit.entry.characterId),
            q,
          ]"
          :style="{ '--tint': hit.entry.accentColor }"
          :class="[
            'hit-item',
            { selected: hit.entry.id === activeEntryId && hit.group.key === group?.key },
          ]"
          :disabled="lock"
          :title="`${hit.group.title} · ${hit.entry.speakerLabel}\n${hit.entry.serif}`"
          @click="emit('chooseEntry', hit.group, hit.entry)"
        >
          <span
            :class="['disc', 'mini', { avatar: Boolean(avatarForId(hit.entry.characterId)) }]"
            aria-hidden="true"
          >
            <img
              v-if="avatarForId(hit.entry.characterId)"
              :src="avatarForId(hit.entry.characterId)!"
              alt=""
              loading="lazy"
              decoding="async"
              draggable="false"
              @error="onAvatarError(hit.entry.characterId)"
            />
            <Music2 v-else />
          </span>
          <span class="hit-body">
            <span class="hit-head">
              <b class="truncate">
                <template v-for="(seg, idx) in highlightSegments(hit.entry.speakerLabel, tokens)" :key="idx">
                  <mark v-if="seg.hit">{{ seg.text }}</mark>
                  <template v-else>{{ seg.text }}</template>
                </template>
              </b>
              <small class="truncate">{{ hit.group.title }}</small>
            </span>
            <span class="hit-snippet">
              <template
                v-for="(seg, idx) in highlightSegments(hit.entry.serif.replace(/\r?\n/g, ' '), tokens)"
                :key="idx"
              >
                <mark v-if="seg.hit">{{ seg.text }}</mark>
                <template v-else>{{ seg.text }}</template>
              </template>
            </span>
          </span>
        </button>
        <p v-if="!flatHits.length" class="hint">
          {{ syncing ? '正在读取语音库…' : '当前标签下没有匹配的台词' }}
        </p>
        <p v-else-if="flatHits.length > 200" class="hint compact">
          已显示前 200 条命中，可补充关键词缩小范围
        </p>
      </template>
    </div>
    <footer>
      {{ viewMode === 'entries' && hasQueryOrFilter ? `${flatHits.length} 条命中` : `${groups.length} 个分组` }}
      <span class="spacer" />{{ data?.status.dataVersion || '尚未同步' }}
    </footer>
  </aside>
</template>
