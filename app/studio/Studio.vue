<script setup lang="ts">
import { computed, ref, shallowRef, onMounted, onBeforeUnmount, watch, nextTick, reactive } from 'vue'
import {
  AudioLines,
  Database,
  X,
  RefreshCw,
  Settings2,
  Sun,
  Moon,
  ChevronDown,
  FolderOpen,
  Download,
  FileText,
  Check,
  CloudDownload,
  Clapperboard,
  Plus,
  Minus,
  PanelLeft,
  PanelRight,
  Volume2,
  VolumeX,
  Square,
  MessageSquareText,
  ChevronRight,
  CircleHelp,
} from 'lucide-vue-next'
import type { CatalogData, VoiceEntry, VoiceGroup, BackgroundPreset, ExportFormat } from './lib/types'
import { frameId } from './lib/frames'
import { call, invoke, pick, catalog, ext, frames, type Info, type Config } from './native'
import { usePlayer } from './player'
import { normalizeTail } from './lib/inputs'
import { useExportJob } from './useExportJob'
import SettingsDialog from './SettingsDialog.vue'
import OnboardingDialog from './OnboardingDialog.vue'
import StageControls from './StageControls.vue'
import LibrarySidebar from './LibrarySidebar.vue'
import Transport from './Transport.vue'
import { useUpdates } from './updates'
import { themeFor } from './theme'
import { markOnboardingSeen, shouldShowOnboarding } from './onboarding'
import {
  buildCatalogSearchIndex,
  entryMatchesCombined,
  entryMatchesFilters,
  entryMatchesInGroup,
  groupMatches,
  highlightSegments,
  tokenizeQuery,
} from './lib/search'
const { info } = defineProps<{ info: Info }>()
const notice = ref(''),
  error = ref(false)
let timer = 0
function tell(message: unknown, failed = false) {
  clearTimeout(timer)
  notice.value = String(message)
  error.value = failed
  timer = window.setTimeout(() => (notice.value = ''), failed ? 12000 : 4500)
}
function fail(e: unknown) {
  tell(e, true)
}
const updates = useUpdates()
const { release, installing, automatic, checkUpdate } = updates
const player = usePlayer(fail)
const {
  engine,
  item,
  host,
  audio,
  loading,
  playing,
  loop,
  time,
  tail,
  total,
  toggle,
  stop,
  seek,
  begin,
  end,
  load,
  clear,
} = player
const data = shallowRef<CatalogData>(),
  cfg = ref<Config>({ manualMaster: false, masterSource: 'moesekai', assetSource: 'auto', ffmpegPath: '', localServerDir: '', outputDir: info.defaultOutputDir }),
  working = ref(false),
  picking = ref(false),
  volume = ref(1),
  showSources = ref(false),
  settings = ref(false),
  onboarding = ref(false)
const dark = ref(localStorage.theme === 'dark'),
  left = ref(true),
  right = ref(true),
  muted = ref(false),
  tab = ref<'birthdayGroups' | 'otherGroups'>('birthdayGroups'),
  q = ref(''),
  favOnly = ref(false),
  characterFilter = ref<number | null>(null),
  unitFilter = ref<string | null>(null),
  matchOnly = ref(false),
  cachedOnly = ref(false)
const sidebarRef = ref<InstanceType<typeof LibrarySidebar>>()
const searchIndex = computed(() => buildCatalogSearchIndex(data.value))
const queryTokens = computed(() => tokenizeQuery(q.value))
const hasQuery = computed(() => queryTokens.value.length > 0)
const activeFilters = computed(() => ({ characterId: characterFilter.value, unit: unitFilter.value }))
const filtered = computed(() => characterFilter.value !== null || unitFilter.value !== null)
const hasCriteria = computed(() => filtered.value || hasQuery.value)
watch(activeFilters, () => { matchOnly.value = filtered.value })
watch(hasCriteria, (active) => {
  if (!active) matchOnly.value = false
})
const group = shallowRef<VoiceGroup>(),
  entry = shallowRef<VoiceEntry>(),
  cached = ref(new Set<number>()),
  busy = ref(''),
  customHash = ref<string>(),
  syncing = ref(true)
const theme = computed(() => themeFor(group.value, entry.value, dark.value))
const costumes = computed(() => data.value?.costumesByChar[entry.value?.characterId || 0] || [])
const lock = computed(() => !!busy.value || syncing.value || installing.value || picking.value || settings.value || onboarding.value)
const preset = ref(frameId(info.smoke ? undefined : localStorage.voiceFrame)),
  viewport = computed(() => frames.find(f => f.id === preset.value) || frames[0]),
  bubble = ref(''),
  showBubble = ref<boolean>(viewport.value.defaultShowBubble),
  bg = ref<BackgroundPreset>('archive'),
  custom = ref<string | null>(null),
  zoom = ref(1.2),
  x = ref(0),
  y = ref(0)
const options = reactive({
  format: 'mp4' as ExportFormat,
  hardware: !info.softwareRendering && localStorage.hardware !== 'false',
  fast: !info.smoke && localStorage.mp4Fast === 'true',
  fps: Number(localStorage.fps) === 30 ? 30 : 60,
})
if (!info.smoke) {
  if (['archive', 'home', 'transparent', 'green', 'blue'].includes(localStorage.voiceBg))
    bg.value = localStorage.voiceBg
  if (['true', 'false'].includes(localStorage.voiceBubble)) showBubble.value = localStorage.voiceBubble === 'true'
  if (['mp4', 'webm_alpha', 'mov_alpha'].includes(localStorage.voiceFormat)) options.format = localStorage.voiceFormat
  tail.value = normalizeTail(Number(localStorage.voiceTail), tail.value)
  watch([bg, showBubble, tail, () => options.format], () => {
    if (bg.value !== 'custom') localStorage.voiceBg = bg.value
    localStorage.voiceBubble = showBubble.value
    localStorage.voiceTail = tail.value
    localStorage.voiceFormat = options.format
  })
}
function onTailChange(e: Event) {
  const input = e.target as HTMLInputElement
  tail.value = normalizeTail(input.valueAsNumber, tail.value)
  input.value = String(tail.value)
}
const visual = computed(() => ({
  viewport: viewport.value,
  zoom: zoom.value,
  offsetX: x.value,
  offsetY: y.value,
  showBubble: showBubble.value,
  bubbleText: bubble.value,
  bgPreset: bg.value,
  customBgDataUrl: custom.value,
}))
function reset() {
  zoom.value = viewport.value.defaultZoom
  x.value = 0
  y.value = viewport.value.defaultOffsetY
}
reset()
if (!info.smoke) localStorage.voiceFrame = preset.value
watch(preset, (a, b) => {
  if (!info.smoke) localStorage.voiceFrame = a
  if (a === 'birthday_16_25' || b === 'birthday_16_25') {
    showBubble.value = viewport.value.defaultShowBubble
    reset()
  }
})
watch(options, () => {
  if (info.smoke) return
  localStorage.fps = options.fps
  localStorage.hardware = options.hardware
  localStorage.mp4Fast = options.fast
})
let visualFrame = 0
watch([visual, engine], () => {
  if (visualFrame || busy.value || picking.value) return
  visualFrame = requestAnimationFrame(() => {
    visualFrame = 0
    if (!busy.value && !picking.value) void engine.value?.setVisualState(visual.value).catch(fail)
  })
})
watch(volume, value => {
  audio.volume = value
  if (value > 0) muted.value = false
})
watch(dark, () => (localStorage.theme = dark.value ? 'dark' : 'light'))
watch(muted, () => (audio.muted = muted.value))
watch(total, () => {
  if (time.value > total.value) {
    stop()
    seek(total.value)
  }
})
let selection = 0
const entries = ref<HTMLDivElement>()
async function select(e: VoiceEntry, auto = true, costume = '') {
  if (lock.value) return
  if (!costume) bubble.value = e.serif
  entry.value = e
  await nextTick()
  entries.value?.querySelector('.selected')?.scrollIntoView({ block: 'nearest' })
  await load(e, costume, auto)
  const loaded = item.value
  if (loaded?.entry.id !== e.id) return
  const defaultModel = loaded.modelBundle === e.modelBundleName
  if (loaded.motionWarning) {
    if (defaultModel) cached.value.delete(e.id)
    tell('仅预览待机姿势。' + loaded.motionWarning, true)
  } else if (defaultModel) cached.value.add(e.id)
}
function skip(sign: number) {
  const rows = takesRows.value
  const items = rows.map((r) => r.entry)
  if (items?.length)
    void select(items[(items.findIndex((e) => e.id === entry.value?.id) + sign + items.length) % items.length]).catch(fail)
}
function matches(e: VoiceEntry) {
  if (!group.value) return false
  if (filtered.value) return entryMatchesCombined(searchIndex.value, group.value, e, queryTokens.value, activeFilters.value)
  return entryMatchesInGroup(searchIndex.value, group.value, e, queryTokens.value)
}
const matchedTakesCount = computed(
  () => (group.value?.entries || []).filter((e) => matches(e)).length,
)
const takesRows = computed(() => {
  const list = group.value?.entries || []
  const rows: { entry: VoiceEntry; index: number; isMatch: boolean }[] = []
  for (let i = 0; i < list.length; i++) {
    const e = list[i]
    const isMatch = matches(e)
    if (matchOnly.value && hasCriteria.value && !isMatch) continue
    if (cachedOnly.value && !cached.value.has(e.id)) continue
    rows.push({ entry: e, index: i, isMatch })
  }
  return rows
})
async function choose(g: VoiceGroup, auto = true, id?: number) {
  if (lock.value) return
  const revision = ++selection
  clear()
  group.value = g
  entry.value = undefined
  cached.value = new Set()
  const hasActiveFilters = characterFilter.value !== null || unitFilter.value !== null
  const e =
    g.entries.find((e) => e.id === id) ||
    g.entries.find(
      (e) =>
        entryMatchesInGroup(searchIndex.value, g, e, queryTokens.value) &&
        entryMatchesFilters(e, activeFilters.value),
    ) ||
    (hasActiveFilters ? g.entries.find((e) => entryMatchesFilters(e, activeFilters.value)) : undefined) ||
    g.entries.find((e) => entryMatchesInGroup(searchIndex.value, g, e, queryTokens.value)) ||
    g.entries[0]
  const ids = call<number[]>('cache', { groupKey: g.key }).catch(() => [])
  if (e) await select(e, auto)
  const loaded = await ids
  if (selection === revision) for (const id of loaded) cached.value.add(id)
}
async function chooseEntry(g: VoiceGroup, e: VoiceEntry) {
  if (lock.value) return
  if (group.value?.key === g.key) {
    await select(e, true)
    return
  }
  await choose(g, true, e.id)
}
async function jumpNextMatch() {
  if (lock.value) return
  const hits = (group.value?.entries || []).filter((e) => matches(e))
  if (hits.length > 0) {
    const idx = hits.findIndex((e) => e.id === entry.value?.id)
    const next = hits[(idx + 1) % hits.length]
    await select(next, true)
    return
  }
  if (!hasQuery.value || !data.value) return
  const primary = tab.value === 'birthdayGroups' ? data.value.birthdayGroups : data.value.otherGroups
  const secondary = tab.value === 'birthdayGroups' ? data.value.otherGroups : data.value.birthdayGroups
  const target =
    primary.find((g) => groupMatches(searchIndex.value, g, queryTokens.value, activeFilters.value)) ||
    secondary.find((g) => groupMatches(searchIndex.value, g, queryTokens.value, activeFilters.value))
  if (target) {
    tab.value = target.isBirthday ? 'birthdayGroups' : 'otherGroups'
    await choose(target, true)
  }
}
async function refresh(mode?: string) {
  if (busy.value) return
  syncing.value = true
  stop()
  try {
    const result: CatalogData & { firstCachedId?: number } =
      mode === 'import' ? await call<CatalogData>('import') : await catalog(mode)
    data.value = result
    syncing.value = false
    if (!result.status.ready) {
      clear()
      group.value = undefined
      entry.value = undefined
      return
    }
    const all = [...result.birthdayGroups, ...result.otherGroups]
    const saved = mode ? group.value?.key : localStorage.voiceGroup
    let g = all.find((g) => g.key === saved) || all[0]
    if (!g) return
    let preferred = Number(localStorage.voiceId)
    if (mode === 'import' && result.firstCachedId) {
      preferred = result.firstCachedId
      g = all.find((g) => g.entries.some((e) => e.id === preferred)) || g
    }
    tab.value = g.isBirthday ? 'birthdayGroups' : 'otherGroups'
    q.value = ''
    favOnly.value = false
    characterFilter.value = null
    unitFilter.value = null
    matchOnly.value = false
    cachedOnly.value = false
    if (mode) tell('语音库已更新')
    if (!info.smoke) await choose(g, false, preferred)
  } catch (e) {
    fail(e)
  } finally {
    syncing.value = false
  }
}
watch(item, (p) => {
  if (p && !info.smoke) {
    localStorage.voiceGroup = group.value?.key
    localStorage.voiceId = p.entry.id
  }
})
function openSettings() {
  showSources.value = false
  settings.value = true
}
function openSources() {
  showSources.value = true
  settings.value = true
}
function closeOnboarding() {
  markOnboardingSeen()
  onboarding.value = false
}
function openSourcesFromGuide() {
  closeOnboarding()
  openSources()
}
async function saved(c: Config) {
  cfg.value = c
  tell('设置已保存')
  try {
    const cat = await call<CatalogData>('catalog')
    if (data.value) data.value = { ...data.value, status: cat.status }
  } catch (e) { fail(e) }
}
function cleared() {
  selection++
  clear()
  cached.value.clear()
}
async function background(id: BackgroundPreset) {
  if (id !== 'custom') {
    bg.value = id
    return
  }
  picking.value = true
  try {
    const r = await pick('image', '选择背景图片')
    if (!r.dataUrl) return
    const stage = await player.ensureStage()
    // Commit the selection only once its texture has decoded successfully.
    await stage.setVisualState({ ...visual.value, bgPreset: id, customBgDataUrl: r.dataUrl })
    custom.value = r.dataUrl
    customHash.value = r.hash
    bg.value = id
  } catch (err) {
    await engine.value?.setVisualState(visual.value).catch(fail)
    fail(err)
  } finally { picking.value = false }
}
function scale(d: number) {
  zoom.value = Math.min(3, Math.max(0.3, Math.round((zoom.value + d) * 100) / 100))
}
let drag: { id: number; x: number; y: number } | undefined
function grab(e: PointerEvent) {
  if (!item.value || lock.value) return
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY }
}
function move(e: PointerEvent) {
  if (!drag || drag.id !== e.pointerId || lock.value) return
  const k = 1080 / (host.value?.clientHeight || 540)
  x.value += (e.clientX - drag.x) * k
  y.value += (e.clientY - drag.y) * k
  drag.x = e.clientX
  drag.y = e.clientY
}
async function saveCurrent(format: 'wav' | 'png') {
  if (lock.value || loading.value || !item.value || !engine.value) return
  picking.value = true
  try {
    if (format === 'png') await engine.value.setVisualState(visual.value)
    const png = format === 'png' ? engine.value.capturePng() : undefined
    await call('save_' + format, { entryId: item.value.entry.id, outputDir: cfg.value.outputDir, png })
    tell('已保存到输出目录 · ' + format.toUpperCase())
  } catch (err) { fail(err) }
  finally { picking.value = false }
}

const { report, job, cancelJob, progress, cancel, resumeAt, changes, needsImage, resumeLabel, detail, failures, temporary, cleanTemporary } =
  useExportJob({ info, player, group, data, cfg, cached, lock, right, busy, visual, customHash, options, tell })
async function copyFailures() {
  try {
    await navigator.clipboard.writeText(failures.value.join('\n'))
    tell('已复制失败清单')
  } catch { fail('请选中失败清单，按 Ctrl+C 复制') }
}
function key(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
    if (installing.value || working.value || onboarding.value || settings.value) return
    e.preventDefault()
    left.value = true
    void nextTick(() => sidebarRef.value?.focusSearch()).catch(fail)
    return
  }
  if (installing.value || working.value || onboarding.value || e.ctrlKey || e.altKey || e.metaKey) return
  if (e.key === 'Escape') {
    settings.value = false
    return
  }
  if (
    settings.value ||
    lock.value ||
    (loading.value && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') ||
    (e.target as HTMLElement).matches('textarea,input,select,button:focus-visible')
  )
    return
  if (!e.repeat && e.key === '/') {
    e.preventDefault()
    left.value = true
    void nextTick(() => sidebarRef.value?.focusSearch()).catch(fail)
    return
  }
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault()
    skip(e.key === 'ArrowUp' ? -1 : 1)
    return
  }
  if (!e.repeat && e.code === 'KeyM') muted.value = !muted.value
  if (!e.repeat && e.code === 'KeyL') loop.value = !loop.value
  if (!item.value) return
  if (e.code === 'Space') {
    e.preventDefault()
    void toggle().catch(fail)
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault()
    begin()
    seek(time.value + (e.key === 'ArrowLeft' ? -0.1 : 0.1))
    void end().catch(fail)
  }
}
onMounted(async () => {
  window.addEventListener('keydown', key)
  if (!info.smoke && automatic.value) void checkUpdate().catch(fail)
  if (shouldShowOnboarding(info.smoke)) onboarding.value = true
  try {
    cfg.value = await invoke<Config>('load_config')
    if (!cfg.value.outputDir) cfg.value.outputDir = info.defaultOutputDir
    await refresh(info.smokeImport ? 'import' : undefined)
    await nextTick()
    if (!info.smoke && data.value) void call('initialized').catch(fail)
    if (info.smoke) {
      if (!data.value) throw Error(notice.value)
      await (
        await import('./smoke')
      ).test(
        info,
        data.value,
        player,
        choose,
        () => visual.value,
        async () => {
          options.fps = 30
          options.hardware = true
          tail.value = 0
          const count = await job('all', resumeAt.value)
          if (count === undefined || error.value) throw Error(notice.value || 'Group export failed')
          if (!report.value.includes('音频处理') || !report.value.includes('动作与表情复用'))
            throw Error('Missing batch timing report')
          return count
        },
      )
    }
  } catch (e) {
    syncing.value = false
    fail(e)
    if (info.smoke) await invoke('smoke_result', { report: { ok: false, error: String(e) } })
  }
})
onBeforeUnmount(() => {
  cancelJob()
  cancelAnimationFrame(visualFrame)
  window.removeEventListener('keydown', key)
  clearTimeout(timer)
})
</script>
<template>
  <div class="studio" :class="{ dark }" :style="theme">
    <header>
      <img class="mark" src="../build/icon.png" alt="" draggable="false" />
      <strong class="brand">Allegro <b>Voice</b></strong
      ><small class="version" :title="info.softwareRendering ? 'WARP 通过 CPU 渲染舞台' : ''">{{ info.shellVersion }}{{ info.softwareRendering ? ' · 软件渲染' : '' }}</small>
      <span class="spacer" />
      <button class="border" aria-label="数据来源" title="配置公开数据源与本地快照" :disabled="lock" @click="openSources">
        <Database />数据来源
      </button>
      <div class="switch source-switch" role="group" aria-label="数据源">
        <button
          class="source"
          title="默认推荐：直接同步在线日服公开数据"
          :aria-pressed="data?.status.mode !== 'local'"
          :disabled="lock"
          @click="refresh('public')"
        >
          日服公开数据</button
        ><button
          class="source"
          :title="cfg.localServerDir ? '切换到已配置的本地快照' : '进阶选项：需先在数据来源中配置本地快照目录，正常使用请选择日服公开数据'"
          :aria-pressed="data?.status.mode === 'local'"
          :disabled="lock"
          @click="cfg.localServerDir ? refresh('local') : openSources()"
        >
          本地快照
        </button>
      </div>
      <button class="border" :disabled="lock" @click="refresh(data?.status.mode || 'public')">
        <RefreshCw :class="{ spin: syncing }" />{{ syncing ? '同步中' : '同步数据' }}
      </button>
      <span class="rule" /><button title="新手引导" aria-label="新手引导" :class="{ on: onboarding }" @click="onboarding = true">
        <CircleHelp /></button
      ><button title="切换外观" @click="dark = !dark">
        <Sun v-if="dark" /><Moon v-else /></button
      ><button title="设置与更新" :class="{ on: release }" :disabled="lock" @click="openSettings">
        <Settings2 /><span v-if="release">有新版本</span>
      </button>
    </header>
    <div class="workspace">
      <LibrarySidebar
        ref="sidebarRef"
        v-show="left"
        v-model:q="q"
        v-model:tab="tab"
        v-model:fav-only="favOnly"
        v-model:character-id="characterFilter"
        v-model:unit="unitFilter"
        :data="data"
        :group="group"
        :index="searchIndex"
        :active-entry-id="entry?.id"
        :lock="lock"
        :syncing="syncing"
        @choose="choose"
        @choose-entry="chooseEntry"
        @next-match="jumpNextMatch"
      />
      <main>
        <div class="bar">
          <button :class="{ on: left }" title="语音库" @click="left = !left"><PanelLeft /></button
          ><span class="rule" /><strong>{{ group?.title || '舞台预览' }}</strong
          ><ChevronRight v-if="entry" /><span class="truncate">{{ entry?.speakerLabel }}</span
          ><span class="spacer" />
          <div class="zoom-pill" role="group" aria-label="画面缩放">
            <button :disabled="lock" title="缩小" @click="scale(-0.05)"><Minus /></button
            ><button class="percent" :disabled="lock" title="重置构图" @click="reset">
              {{ Math.round(zoom * 100) }}%</button
            ><button :disabled="lock" title="放大" @click="scale(0.05)"><Plus /></button>
          </div>
          <div class="volume">
            <button :title="muted ? '恢复声音 (M)' : '静音 (M)'" @click="muted = !muted">
              <VolumeX v-if="muted || !volume" /><Volume2 v-else />
            </button>
            <label>试听音量 {{ Math.round(volume * 100) }}%
              <input v-model.number="volume" type="range" min="0" max="1" step="0.01" />
            </label>
          </div><span class="rule" /><button
            :class="{ on: right }"
            title="画面与导出"
            :disabled="!!busy"
            @click="right = !right"
          >
            <PanelRight />
          </button>
        </div>
        <section class="stage" @wheel.prevent="!lock && scale($event.deltaY < 0 ? 0.05 : -0.05)">
          <div
            ref="host"
            class="canvas"
            :class="{ invisible: !item && !busy }"
            :style="{
              aspectRatio: viewport.width + '/' + viewport.height,
              width: `min(100cqw, ${(100 * viewport.width) / viewport.height}cqh)`,
            }"
            @pointerdown="grab"
            @pointermove="move"
            @lostpointercapture="drag = undefined"
            @dblclick="!lock && reset()"
          />
          <div v-if="!item && !busy" class="welcome">
            <div class="signal" aria-hidden="true">
              <div v-for="side in 2" :key="side" class="bars">
                <i v-for="(h, i) in [8,14,6,12,22,38,20,10,18,30,54,76,40,24,12,26,48,32,16]"
                   :key="i" :style="{ height: h + '%' }" />
              </div>
              <div class="emblem"><AudioLines /></div>
            </div>
            <h1>
              {{
                loading
                  ? '正在准备舞台'
                  : syncing
                    ? '正在读取语音库'
                    : !data?.status.ready
                      ? '从一条语音开始'
                      : entry
                        ? '语音暂时无法加载'
                        : '选择一条语音'
              }}
            </h1>
            <p>
              {{
                loading || syncing
                  ? '请稍候…'
                  : !data?.status.ready
                    ? '同步日服公开数据，或从本地快照载入语音库。'
                    : '在左侧选择分组，点击台词即可试听。'
              }}
            </p>
            <div v-if="!lock && !loading && !data?.status.ready" class="line">
              <button class="primary" @click="refresh('public')"><CloudDownload />同步语音库</button>
              <button class="border" @click="refresh('import')"><FolderOpen />导入 1.x 资源缓存</button>
            </div>
            <button v-else-if="!lock && !loading && entry" class="border" @click="select(entry)">
              <RefreshCw />重试
            </button>
          </div>
        </section>
        <Transport
          :lip="item?.lipSync"
          :playing="playing"
          :time="time"
          :total="total"
          :loop="loop"
          :disabled="lock || !item || loading"
          @toggle="toggle"
          @skip="skip"
          @begin="begin"
          @end="end"
          @seek="seek"
          @loop="loop = !loop"
        />
        <section class="takes">
          <div class="line">
            <MessageSquareText />
            <h2>台词</h2>
            <small>{{
              hasCriteria
                ? `命中 ${matchedTakesCount} / ${group?.entries.length || 0} 条`
                : `${group?.entries.length || 0} 条`
            }}</small>
            <button
              v-if="group && hasCriteria"
              class="chip-btn"
              :class="{ on: matchOnly }"
              :aria-pressed="matchOnly"
              title="仅显示符合筛选和搜索条件的台词"
              @click="matchOnly = !matchOnly"
            >
              {{ matchOnly ? '查看全部' : '仅看命中' }}
            </button>
            <button
              v-if="group && hasCriteria && matchedTakesCount > 1"
              class="chip-btn"
              :disabled="lock"
              title="跳到下一条命中台词（Enter）"
              @click="jumpNextMatch"
            >
              下一条
            </button>
            <button
              v-if="group"
              class="chip-btn"
              :class="{ on: cachedOnly }"
              :aria-pressed="cachedOnly"
              title="仅显示当前分组中已缓存到本地的台词"
              @click="cachedOnly = !cachedOnly"
            >
              仅看已缓存
            </button>
            <span class="spacer" />
            <button :disabled="!group || lock || loading" @click="job('cache')">
              <CloudDownload />缓存整组 {{ cached.size }} / {{ group?.entries.length || 0 }}
            </button>
            <button :disabled="!group || lock || loading" @click="job('text')"><FileText />导出台词</button>
          </div>
          <div ref="entries" class="scroll rows">
            <button
              v-for="row in takesRows"
              :key="row.entry.id"
              v-memo="[
                row.entry,
                row.index,
                row.isMatch,
                entry?.id === row.entry.id,
                playing && row.entry.id === entry?.id,
                cached.has(row.entry.id),
                lock,
                q, characterFilter, unitFilter,
              ]"
              :class="['take', { selected: entry?.id === row.entry.id, match: row.isMatch }]"
              :disabled="lock"
              :title="row.entry.serif"
              @click="select(row.entry)"
            >
              <AudioLines v-if="playing && row.entry.id === entry?.id" /><small v-else>{{
                String(row.index + 1).padStart(2, '0')
              }}</small
              ><i :style="{ background: row.entry.accentColor }" /><b class="truncate">
                <template v-for="(seg, idx) in highlightSegments(row.entry.speakerLabel, queryTokens)" :key="idx">
                  <mark v-if="seg.hit">{{ seg.text }}</mark>
                  <template v-else>{{ seg.text }}</template>
                </template> </b
              ><span class="truncate">
                <template
                  v-for="(seg, idx) in highlightSegments(row.entry.serif.replace(/\r?\n/g, ' '), queryTokens)"
                  :key="idx"
                >
                  <mark v-if="seg.hit">{{ seg.text }}</mark>
                  <template v-else>{{ seg.text }}</template>
                </template> </span
              ><Check v-if="cached.has(row.entry.id)" />
            </button>
            <p v-if="!group" class="hint">选中分组后，在这里切换说话人和台词。</p>
            <div v-else-if="!takesRows.length" class="hint takes-empty">
              <span>当前筛选条件下没有可显示的台词</span>
              <button class="chip-btn" @click="matchOnly = false; cachedOnly = false">显示全部台词</button>
            </div>
          </div>
        </section>
      </main>
      <aside v-show="right" class="controls">
        <div class="scroll">
          <StageControls v-model:preset="preset" v-model:show-bubble="showBubble" v-model:bubble="bubble"
            :lock="lock" :entry="entry" :item="item" :loading="loading" :costumes="costumes" :bg="bg"
            @reset="reset" @background="background" @costume="entry && select(entry, false, $event)" />
          <fieldset :disabled="lock">
            <div class="line">
              <Clapperboard />
              <h2>导出</h2>
              <span class="spacer" /><button
                title="打开输出目录"
                @click="invoke('open_dir', { target: 'output' }).catch(fail)"
              >
                <FolderOpen />
              </button>
            </div>
            <div class="switch">
              <button
                v-for="f in ['mp4', 'webm_alpha', 'mov_alpha'] as const"
                :key="f"
                :aria-pressed="options.format === f"
                @click="options.format = f"
              >
                {{ ext(f).toUpperCase() }}
              </button>
            </div>
            <div class="export-pair">
              <label
                >帧率<select v-model="options.fps">
                  <option :value="60">60 fps</option>
                  <option :value="30">30 fps</option>
                </select></label
              >
              <label
                >尾延<span class="unit-input"
                  ><input
                    type="number"
                    min="0"
                    max="60"
                    step="0.5"
                    :value="tail"
                    @change="onTailChange"
                  /><span>秒</span></span
                ></label
              >
            </div>
            <label
              v-if="options.format === 'mp4'"
              title="兼容模式固定为 BT.709 有限范围，适合 VLC 和剪辑软件。快速模式使用编码器原生范围。"
            >
              色彩<select v-if="options.hardware" v-model="options.fast">
                <option :value="false">兼容 · BT.709 有限</option>
                <option :value="true">快速 · 自动范围</option></select
              ><select v-else disabled>
                <option>兼容 · BT.709 有限</option>
              </select>
            </label>
            <label v-if="options.format === 'mp4'" class="check"
              ><input type="checkbox" v-model="options.hardware" />优先使用硬件编码</label
            ><small v-else>自动使用透明背景 · {{ options.format === 'mov_alpha' ? 'ProRes 4444' : 'VP9' }}</small>
            <div class="line">
              <button class="border" :disabled="!item || loading" @click="saveCurrent('wav')">保存语音 WAV</button>
              <button class="border" :disabled="!item || loading" @click="saveCurrent('png')">保存画面 PNG</button>
            </div>
            <button class="path" :title="cfg.outputDir" @click="openSettings">
              <span class="truncate">{{ cfg.outputDir }}</span><ChevronDown />
            </button>
          </fieldset>
          <section v-if="report || failures.length || temporary" class="report">
            <details v-if="report">
              <summary>{{ report.split('\n', 1)[0] }}</summary>
              <textarea readonly aria-label="导出耗时明细" rows="6" :value="report" @focus="($event.target as HTMLTextAreaElement).select()" />
            </details>
            <small v-if="temporary">{{ temporary }} <button :disabled="lock" @click="cleanTemporary">清理残留文件</button></small>
            <template v-if="failures.length">
              <strong>失败清单 · {{ failures.length }} 条</strong>
              <textarea readonly aria-label="失败清单" rows="4" :value="failures.join('\n')" @focus="($event.target as HTMLTextAreaElement).select()" />
              <button class="border" @click="copyFailures">复制清单</button>
            </template>
          </section>
        </div>
        <div class="actions" :class="{ working: !!busy }">
          <template v-if="busy"
            ><progress :value="progress" max="1" /><span class="truncate"
              >{{ busy }} · {{ Math.round(progress * 100) }}%</span
            ><small v-if="detail">{{ detail }}</small>
            <button class="border" @click="cancelJob" :disabled="cancel">
              <Square />{{ cancel ? '正在停止…' : '取消任务' }}
            </button></template
          >
          <button v-else-if="data && !data.status.ffmpegAvailable" class="border" @click="openSettings">
            设置 FFmpeg
          </button>
          <template v-else
            ><button
              v-if="item?.motionWarning && entry"
              class="primary"
              :disabled="lock || loading"
              :title="item.motionWarning"
              @click="select(entry, false, item.modelBundle)"
            ><RefreshCw />重试原动作</button>
            <button v-else class="primary" :disabled="!item || lock || loading" @click="job('one')">
              <Download />导出当前视频</button
            ><button class="border" :disabled="!group || lock || loading" @click="job('all')">
              导出整组
            </button>
            <template v-if="resumeAt">
              <small v-if="changes.length" class="difference">与上次不同 · {{ changes.join('、') }}</small>
              <small v-if="needsImage">请重新选择上次使用的自定义图片。</small>
              <button class="border resume" :disabled="lock || loading || needsImage" @click="job('all', resumeAt)">
                {{ resumeLabel }}
              </button>
            </template>
          </template>
        </div>
      </aside>
    </div>
    <SettingsDialog v-if="settings" :sources-first="showSources" :status="data?.status" v-model:working="working" :cfg="cfg" :info="info" :updates="updates" :loading="loading"
      @close="settings = false" @saved="saved" @fail="fail" @stop="stop" @cleared="cleared" />
    <OnboardingDialog v-if="onboarding" :has-local-snapshot="Boolean(cfg.localServerDir)" :source-mode="data?.status.mode"
      @close="closeOnboarding" @open-sources="openSourcesFromGuide" />
    <div v-if="notice" :class="['toast', { error }]" role="status">
      {{ notice }}<button title="关闭提示" @click="notice = ''"><X /></button>
    </div>
  </div>
</template>
