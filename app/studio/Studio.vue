<script setup lang="ts">
import { computed, ref, shallowRef, onMounted, onBeforeUnmount, watch, nextTick, reactive } from 'vue'
import {
  AudioLines,
  Search,
  RefreshCw,
  Settings2,
  Sun,
  Moon,
  ChevronDown,
  FolderOpen,
  RotateCcw,
  Download,
  FileText,
  Check,
  CloudDownload,
  X,
  SlidersHorizontal,
  Clapperboard,
  Plus,
  Minus,
  LibraryBig,
  PanelLeft,
  PanelRight,
  Volume2,
  VolumeX,
  Square,
  ImagePlus,
  Music2,
  MessageSquareText,
  ChevronRight,
  Heart,
} from 'lucide-vue-next'
import type { CatalogData, VoiceEntry, VoiceGroup, BackgroundPreset, ExportFormat } from './lib/types'
import { call, invoke, pick, catalog, prepare, ext, frames, render, join, type Info, type Config } from './native'
import { usePlayer } from './player'
import { resumeIndex, type Checkpoint } from './lib/batch'
import Transport from './Transport.vue'
import { useUpdates } from './updates'
import { themeFor } from './theme'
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
const {
  release,
  checking,
  installing,
  message: updateMessage,
  automatic,
  checkUpdate,
  installUpdate,
} = useUpdates()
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
  cfg = ref<Config>({ ffmpegPath: '', localServerDir: '', outputDir: info.defaultOutputDir }),
  draft = ref({ ...cfg.value }),
  settings = ref(false)
const dark = ref(localStorage.theme === 'dark'),
  left = ref(true),
  right = ref(true),
  muted = ref(false),
  tab = ref<'birthdayGroups' | 'otherGroups'>('birthdayGroups'),
  q = ref(''),
  favOnly = ref(false)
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
const group = shallowRef<VoiceGroup>(),
  entry = shallowRef<VoiceEntry>(),
  cached = ref(new Set<number>()),
  busy = ref(''),
  progress = ref(0),
  cancel = ref(false),
  syncing = ref(true)
const theme = computed(() => themeFor(group.value, entry.value, dark.value))
const settingsChanged = computed(() =>
  (Object.keys(draft.value) as (keyof Config)[]).some((key) => draft.value[key] !== cfg.value[key]),
)
const groups = computed(() => {
  let s = q.value.toLowerCase().trim()
  return (data.value?.[tab.value] || []).filter(
    (g) =>
      (!favOnly.value || favorites.value.has(g.key)) &&
      (!s ||
        g.title.toLowerCase().includes(s) ||
        g.entries.some((e) => (e.speakerLabel + e.serif + e.voice + e.id).toLowerCase().includes(s))),
  )
})
const costumes = computed(() => data.value?.costumesByChar[entry.value?.characterId || 0] || [])
const lock = computed(() => !!busy.value || syncing.value || installing.value)
const preset = ref(info.smoke ? 0 : Number(localStorage.voiceFrame) || 0),
  viewport = computed(() => frames[preset.value] || frames[0]),
  bubble = ref(''),
  showBubble = ref(preset.value !== 4),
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
const backgrounds = [
  ['archive', '角色档案'],
  ['home', '主界面'],
  ['transparent', '透明'],
  ['green', '绿幕'],
  ['blue', '蓝幕'],
  ['custom', '自定义'],
] as const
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
  zoom.value = preset.value === 4 ? 1.09 : 1.2
  x.value = 0
  y.value = preset.value === 4 ? 12 : 0
}
reset()
watch(preset, (a, b) => {
  localStorage.voiceFrame = a
  if (a === 4 || b === 4) {
    showBubble.value = a !== 4
    reset()
  }
})
watch(options, () => {
  if (info.smoke) return
  localStorage.fps = options.fps
  localStorage.hardware = options.hardware
  localStorage.mp4Fast = options.fast
})
watch([visual, engine], () => {
  if (!busy.value) void engine.value?.setVisualState(visual.value).catch(fail)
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
const list = ref<HTMLDivElement>(),
  entries = ref<HTMLDivElement>()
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
  const items = group.value?.entries
  if (items?.length)
    void select(items[(items.findIndex((e) => e.id === entry.value?.id) + sign + items.length) % items.length])
}
async function choose(g: VoiceGroup, auto = true, id?: number) {
  if (lock.value) return
  const revision = ++selection
  clear()
  group.value = g
  entry.value = undefined
  cached.value = new Set()
  const query = q.value.toLowerCase().trim()
  const e =
    g.entries.find((e) => e.id === id) ||
    g.entries.find((e) => query && (e.speakerLabel + e.serif + e.voice + e.id).toLowerCase().includes(query)) ||
    g.entries[0]
  const ids = call<number[]>('cache', { groupKey: g.key }).catch(() => [])
  if (e) await select(e, auto)
  const loaded = await ids
  if (selection === revision) for (const id of loaded) cached.value.add(id)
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
function changeTab(key: typeof tab.value) {
  tab.value = key
  q.value = ''
  if (list.value) list.value.scrollTop = 0
}
async function save() {
  try {
    const c = { ...draft.value, outputDir: draft.value.outputDir.trim() || info.defaultOutputDir }
    await invoke('save_config', { cfg: c })
    cfg.value = c
    settings.value = false
    const cat = await call<CatalogData>('catalog')
    if (data.value) data.value = { ...data.value, status: cat.status }
    tell('设置已保存')
  } catch (e) {
    fail(e)
  }
}
function restartWithUpdate() {
  stop()
  void installUpdate()
}
function openSettings() {
  draft.value = { ...cfg.value }
  settings.value = true
}
async function choosePath(key: keyof Config) {
  const r = await pick(key === 'ffmpegPath' ? 'exe' : 'dir', '选择路径')
  if (r.path) draft.value[key] = r.path
}
async function background(id: BackgroundPreset) {
  if (id === 'custom') {
    const r = await pick('image', '选择背景图片')
    if (!r.dataUrl) return
    custom.value = r.dataUrl
  }
  bg.value = id
}
function scale(d: number) {
  zoom.value = Math.min(3, Math.max(0.3, Math.round((zoom.value + d) * 100) / 100))
}
let drag: { id: number; x: number; y: number } | undefined
let controller: AbortController | undefined
function cancelJob() {
  cancel.value = true
  controller?.abort()
}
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
const checkpoint = shallowRef(info.checkpoint)
const resumeAt = computed(() => resumeIndex(checkpoint.value, group.value, cfg.value.outputDir,
  options.format, data.value?.status.dataVersion || ''))
async function saveProgress(next: Checkpoint | null) {
  await call('checkpoint', { checkpoint: next })
  checkpoint.value = next
}
async function job(kind: 'cache' | 'one' | 'all' | 'text', start = 0) {
  const g = group.value,
    stage = engine.value,
    original = item.value
  if (!g || lock.value || loading.value) return
  const exportVideo = kind === 'one' || kind === 'all'
  if (exportVideo && (!stage || !original)) return
  right.value = true
  cancel.value = false
  controller = new AbortController()
  progress.value = start / Math.max(1, g.entries.length)
  busy.value = '准备中'
  const out = kind === 'one' ? cfg.value.outputDir : join(cfg.value.outputDir, g.key)
  const batch = kind === 'all' ? {
    key: g.key, directory: cfg.value.outputDir, format: options.format,
    version: data.value?.status.dataVersion || '', ids: g.entries.map(e => e.id),
  } : undefined
  let done = start
  if (exportVideo) stop()
  try {
    if (batch && !start) await saveProgress({ ...batch, next: 0 })
    if (kind === 'text' || (kind === 'all' && !start)) await call('text', { groupKey: g.key, outputDir: out })
    if (kind === 'text') {
      tell('已保存台词文本和 JSON')
      return
    }
    const queue = kind === 'one' ? [original!.entry] : g.entries
    for (let i = start; i < queue.length; i++) {
      const e = queue[i]
      if (cancel.value) break
      busy.value = `${exportVideo ? '导出' : '缓存'} ${i + 1} / ${queue.length} · ${e.characterName}`
      const p = kind === 'one' ? original! : await prepare(e.id)
      if (p.motionWarning) {
        if (kind !== 'one') cached.value.delete(e.id)
        throw Error(p.motionWarning)
      }
      if (kind !== 'one') cached.value.add(e.id)
      if (cancel.value) break
      if (exportVideo) {
        if (kind === 'all') await stage!.loadEntry(p)
        if (cancel.value) break
        const file = `${e.id}_${e.characterName.replace(/[<>:"/\\|?*]/g, '_')}.${ext(options.format)}`
        await render(
          stage!,
          p,
          { ...visual.value, bubbleText: kind === 'one' ? bubble.value : e.serif },
          { ...options, tail: tail.value },
          join(out, file),
          () => cancel.value,
          (f) => (progress.value = (i + f) / queue.length),
          controller.signal,
        )
      }
      done++
      // Advance only after FFmpeg has closed and the final rename succeeded.
      if (batch) await saveProgress(done === queue.length ? null : { ...batch, next: done })
      progress.value = done / queue.length
    }
    tell(`${cancel.value ? '已停止' : exportVideo ? '导出完成' : '缓存完成'} · ${done}/${queue.length}`)
    return done
  } catch (e) {
    if (cancel.value) tell(batch ? `已取消，已完成 ${done}/${g.entries.length} 条` : '已取消')
    else fail(`${busy.value} · ${e}`)
  } finally {
    try {
      if (exportVideo && stage && original) {
        if (kind === 'all') await stage.loadEntry(original)
        await stage.setVisualState(visual.value)
        await stage.seekTo(time.value)
      }
    } catch (e) {
      fail(e)
    }
    controller = undefined
    busy.value = ''
  }
}
function key(e: KeyboardEvent) {
  if (installing.value) return
  if (e.key === 'Escape') {
    settings.value = false
    return
  }
  if (
    settings.value ||
    lock.value ||
    loading.value ||
    !item.value ||
    (e.target as HTMLElement).matches('textarea,input,select,button:focus-visible')
  )
    return
  if (e.code === 'Space') {
    e.preventDefault()
    void toggle()
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault()
    begin()
    seek(time.value + (e.key === 'ArrowLeft' ? -0.1 : 0.1))
    void end()
  }
}
onMounted(async () => {
  window.addEventListener('keydown', key)
  if (!info.smoke && automatic.value) void checkUpdate()
  try {
    cfg.value = await invoke<Config>('load_config')
    if (!cfg.value.outputDir) cfg.value.outputDir = info.defaultOutputDir
    await refresh(info.smokeImport ? 'import' : undefined)
    await nextTick()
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
  window.removeEventListener('keydown', key)
  clearTimeout(timer)
})
</script>
<template>
  <div class="studio" :class="{ dark }" :style="theme">
    <header>
      <img class="mark" src="../build/icon.png" alt="" draggable="false" />
      <strong class="brand">Allegro <b>Voice</b></strong
      ><small class="version">{{ info.shellVersion }}{{ info.softwareRendering ? ' · WARP' : '' }}</small>
      <span class="spacer" />
      <div class="switch source-switch" role="group" aria-label="数据源">
        <button
          class="source"
          :aria-pressed="data?.status.mode !== 'local'"
          :disabled="lock"
          @click="refresh('public')"
        >
          日服公开数据</button
        ><button
          class="source"
          :aria-pressed="data?.status.mode === 'local'"
          :disabled="lock"
          @click="cfg.localServerDir ? refresh('local') : openSettings()"
        >
          本地快照
        </button>
      </div>
      <button class="border" :disabled="lock" @click="refresh(data?.status.mode || 'public')">
        <RefreshCw :class="{ spin: syncing }" />{{ syncing ? '同步中' : '同步数据' }}
      </button>
      <span class="rule" /><button title="切换外观" @click="dark = !dark">
        <Sun v-if="dark" /><Moon v-else /></button
      ><button title="设置与更新" :class="{ on: release }" :disabled="lock" @click="openSettings">
        <Settings2 /><span v-if="release">有新版本</span>
      </button>
    </header>
    <div class="workspace">
      <aside v-show="left" class="library">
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
            <button :disabled="lock" @click="choose(g)" :title="g.title">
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
          <button :title="muted ? '恢复声音' : '静音'" @click="muted = !muted">
            <VolumeX v-if="muted" /><Volume2 v-else /></button
          ><span class="rule" /><button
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
            <small>{{ group?.entries.length || 0 }} 条</small><span class="spacer" />
            <button :disabled="!group || lock || loading" @click="job('cache')">
              <CloudDownload />缓存整组 {{ cached.size }} / {{ group?.entries.length || 0 }}
            </button>
            <button :disabled="!group || lock || loading" @click="job('text')"><FileText />导出台词</button>
          </div>
          <div ref="entries" class="scroll rows">
            <button
              v-for="(e, i) in group?.entries"
              :key="e.id"
              v-memo="[e, i, entry?.id === e.id, playing && e.id === entry?.id, cached.has(e.id), lock]"
              :class="['take', { selected: entry?.id === e.id }]"
              :disabled="lock"
              :title="e.serif"
              @click="select(e)"
            >
              <AudioLines v-if="playing && e.id === entry?.id" /><small v-else>{{
                String(i + 1).padStart(2, '0')
              }}</small
              ><i :style="{ background: e.accentColor }" /><b class="truncate">{{ e.speakerLabel }}</b
              ><span class="truncate">{{ e.serif.replaceAll('\n', ' ') }}</span
              ><Check v-if="cached.has(e.id)" />
            </button>
            <p v-if="!group" class="hint">选中分组后，在这里切换说话人和台词。</p>
          </div>
        </section>
      </main>
      <aside v-show="right" class="controls">
        <div class="scroll">
          <fieldset :disabled="lock">
            <div class="line">
              <SlidersHorizontal />
              <h2>画面</h2>
              <span class="spacer" /><button title="重置构图" @click="reset"><RotateCcw /></button>
            </div>
            <label
              >画幅<select v-model="preset">
                <option v-for="(f, i) in frames" :key="i" :value="i">{{ f.name }}</option>
              </select></label
            >
            <label
              >服装<select
                :value="item?.modelBundle || entry?.modelBundleName"
                :disabled="!entry || loading"
                @change="entry && select(entry, false, ($event.target as HTMLSelectElement).value)"
              >
                <option :value="entry?.modelBundleName">默认服装</option>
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
                @click="background(id)"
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
          <fieldset :disabled="lock">
            <div class="line">
              <Clapperboard />
              <h2>视频导出</h2>
              <span class="spacer" /><button
                title="打开输出目录"
                @click="invoke('open_dir', { path: cfg.outputDir }).catch(fail)"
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
            <label
              >帧率<select v-model="options.fps">
                <option :value="60">60 fps</option>
                <option :value="30">30 fps</option>
              </select></label
            >
            <label
              >尾延
              <input
                type="number"
                min="0"
                max="60"
                step="0.5"
                :value="tail"
                @change="tail = Math.max(0, Math.min(60, Number(($event.target as HTMLInputElement).value)))"
              />
              秒</label
            >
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
            <button class="path" :title="cfg.outputDir" @click="openSettings">
              <span class="truncate">{{ cfg.outputDir }}</span><ChevronDown />
            </button>
          </fieldset>
        </div>
        <div class="actions" :class="{ working: !!busy }">
          <template v-if="busy"
            ><progress :value="progress" max="1" /><span class="truncate"
              >{{ busy }} · {{ Math.round(progress * 100) }}%</span
            ><button class="border" @click="cancelJob" :disabled="cancel">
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
              <Download />导出当前语音</button
            ><button class="border" :disabled="!item || lock || loading" @click="job('all')">
              导出整组
            </button>
            <button v-if="resumeAt" class="border resume" :disabled="!item || lock || loading"
              title="保留之前的条目，后续使用当前画面和视频设置。请先核对输出目录。"
              @click="job('all', resumeAt)">按当前设置从第 {{ resumeAt + 1 }} 条继续</button>
          </template>
        </div>
      </aside>
    </div>
    <div v-if="settings" class="overlay" @click.self="!installing && (settings = false)">
      <section role="dialog" aria-label="设置与更新" aria-modal="true" class="dialog">
        <div class="line">
          <Settings2 />
          <h2>设置与更新</h2>
          <span class="spacer" /><button title="关闭" :disabled="installing" @click="settings = false">
            <X />
          </button>
        </div>
        <label
          v-for="(label, k) in {
            outputDir: '导出目录',
            ffmpegPath: 'FFmpeg 程序',
            localServerDir: '本地快照目录',
          }"
          :key="k"
          >{{ label
          }}<span class="line"
            ><input
              :disabled="installing"
              v-model.trim="draft[k]"
              :placeholder="k === 'ffmpegPath' ? '自动查找系统 FFmpeg' : '选择文件夹'" /><button
              :disabled="installing"
              @click="choosePath(k)"
              :title="label"
            >
              <FolderOpen /></button></span
        ></label>
        <section class="updates">
          <div class="line">
            <div>
              <strong>应用更新</strong><br /><small>Studio {{ info.shellVersion }}</small>
            </div>
            <span class="spacer" />
            <button class="border" :disabled="checking || installing" @click="checkUpdate">
              <RefreshCw :class="{ spin: checking }" />{{ checking ? '检查中…' : '检查更新' }}
            </button>
          </div>
          <label class="auto-check"
            ><input type="checkbox" v-model="automatic" :disabled="installing" />启动时检查 GitHub 上的 Studio
            更新</label
          >
          <template v-if="release">
            <strong>发现 {{ release.version }} · {{ (release.size / 1048576).toFixed(1) }} MiB</strong>
            <p v-if="release.notes" class="release-notes">{{ release.notes }}</p>
            <small v-if="settingsChanged">请先保存设置，再打开此窗口安装更新。</small>
            <small v-else>将保留旧版程序备份。重启会丢失未导出的编辑，请先导出作品。</small>
            <button
              class="primary"
              :disabled="lock || checking || loading || settingsChanged"
              @click="restartWithUpdate"
            >
              <Download />{{ installing ? '正在更新…' : '下载更新并重启' }}
            </button>
          </template>
          <p v-if="updateMessage" role="status">{{ updateMessage }}</p>
        </section>
        <div class="line">
          <button @click="invoke('open_dir', { path: info.cacheDir }).catch(fail)">
            <FolderOpen />打开缓存目录</button
          ><span class="spacer" /><button class="primary" :disabled="installing" @click="save">
            <Check />保存设置
          </button>
        </div>
      </section>
    </div>
    <div v-if="notice" :class="['toast', { error }]" role="status">
      {{ notice }}<button title="关闭提示" @click="notice = ''"><X /></button>
    </div>
  </div>
</template>
