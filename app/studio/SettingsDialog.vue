<script setup lang="ts">
import { computed, nextTick, ref, onMounted, watch } from 'vue'
import { Settings2, X, FolderOpen, RefreshCw, Download, Check } from 'lucide-vue-next'
import { call, invoke, pick, type Info, type Config } from './native'
import type { useUpdates } from './updates'
import type { SourceStatus, MasterSource } from './lib/types'
import { nextTabIndex } from './lib/nav'
import AboutStudio from './AboutStudio.vue'

const props = defineProps<{ sourcesFirst: boolean; status?: SourceStatus; info: Info; cfg: Config; updates: ReturnType<typeof useUpdates>; loading: boolean }>()
const emit = defineEmits<{ close: []; saved: [cfg: Config]; cleared: []; stop: [] }>()
const { release, installing, checking, automatic, checkUpdate, installUpdate, downloaded, message: updateMessage } = props.updates

const tabOrder = ['general', 'sources', 'about'] as const
const tabs = { general: '常规与更新', sources: '数据来源', about: '关于与许可' }
const tab = ref<keyof typeof tabs>(props.sourcesFirst ? 'sources' : 'general')
const names: Record<MasterSource, string> = { moesekai: 'MoeSekai', github: 'MoeSekai · GitHub', haruki: 'Team Haruki', kotori: 'Kotori 8823' }
const origins: Record<string, string> = { ...names, official: '日服官方', cache: '本地缓存', local: '本地快照' }
type Measurement = { source: string; ms: number | null; error: string | null }
type Diagnostics = { measurements: { masters: Measurement[]; assets: Measurement[] }; actual: { tables: string[]; index: string | null; lastDownload: string | null } }

const report = ref<Diagnostics>(), testing = ref(false), dialogError = ref('')
const reportError = (e: unknown) => { dialogError.value = String(e) }
const origin = (id: string | null) => (id && origins[id]) || '暂无记录'
const latency = (rows: Measurement[] | undefined, id: string) => {
  const row = rows?.find(r => r.source === id)
  return row ? [row.ms == null ? '' : row.ms + ' ms', row.error].filter(Boolean).join(' · ') : '未测速'
}
async function diagnose(test = false) {
  if (testing.value) return
  if (test) dialogError.value = ''
  testing.value = true
  try { report.value = await call<Diagnostics>(test ? 'test_sources' : 'source_info') }
  catch (e) { reportError(e) }
  finally { testing.value = false }
}
watch(tab, v => { if (v === 'sources') void diagnose() }, { immediate: true })

const draft = ref({ ...props.cfg })
const settingsChanged = computed(() => (Object.keys(draft.value) as (keyof Config)[]).some(k => draft.value[k] !== props.cfg[k]))
const working = defineModel<boolean>('working', { default: false })
const lock = computed(() => installing.value || working.value)
const size = (b: number) => (b / 1048576).toFixed(1) + ' MiB'

const dialogEl = ref<HTMLDialogElement>()
let closed = false
let pressedOutside = false

function notifyClose() {
  if (closed) return
  closed = true
  emit('close')
}
function dismiss() {
  if (lock.value) return
  if (dialogEl.value?.open) dialogEl.value.close()
  notifyClose()
}
function onNativeCancel(e: Event) {
  if (lock.value) e.preventDefault()
}
function onNativeClose() {
  notifyClose()
}
function isOutside(e: PointerEvent) {
  const { left, right, top, bottom } = dialogEl.value!.getBoundingClientRect()
  return e.clientX < left || e.clientX > right || e.clientY < top || e.clientY > bottom
}
function onBackdropPointerDown(e: PointerEvent) {
  pressedOutside = !('closedBy' in HTMLDialogElement.prototype) && isOutside(e)
}
function onBackdropPointerUp(e: PointerEvent) {
  if (pressedOutside && isOutside(e) && !lock.value) dismiss()
  pressedOutside = false
}
function onTabKeydown(e: KeyboardEvent) {
  if (lock.value) return
  const next = nextTabIndex(tabOrder.indexOf(tab.value), tabOrder.length, e.key)
  if (next < 0) return
  e.preventDefault()
  tab.value = tabOrder[next]
  document.getElementById('settings-tab-' + tab.value)?.focus()
}

async function choosePath(key: 'outputDir' | 'ffmpegPath' | 'localServerDir') {
  dialogError.value = ''
  try { const r = await pick(key === 'ffmpegPath' ? 'exe' : 'dir', '选择路径'); if (r.path) draft.value[key] = r.path }
  catch (e) { reportError(e) }
}
async function save(close = true) {
  if (lock.value) return
  dialogError.value = ''
  working.value = true
  try {
    const c = { ...draft.value, outputDir: draft.value.outputDir.trim() || props.info.defaultOutputDir }
    await invoke('save_config', { cfg: c })
    draft.value = c; emit('saved', c)
  } catch (e) { reportError(e); return }
  finally { working.value = false }
  if (close) {
    await nextTick()
    dismiss()
  }
}
const restartWithUpdate = () => { emit('stop'); void installUpdate() }

type Stats = { total: number; old: number; bundles: number; unpacked: number; freed: number }
const stats = ref<Stats>(), statsError = ref(false), confirm = ref<'all' | 'old'>()
onMounted(async () => {
  const dlg = dialogEl.value
  if (dlg && !dlg.open && typeof dlg.showModal === 'function') dlg.showModal()
  try { stats.value = await call<Stats>('cache_stats') }
  catch (e) { statsError.value = true; reportError(e) }
})
async function clean() {
  const mode = confirm.value
  if (lock.value || !mode || props.loading) return
  dialogError.value = ''
  working.value = true; emit('stop')
  try {
    stats.value = await call<Stats>('clean_cache', { mode })
    if (mode === 'all') emit('cleared')
  } catch (e) {
    reportError(e)
    const updated = await call<Stats>('cache_stats').catch(() => undefined)
    if (updated && stats.value && updated.unpacked !== stats.value.unpacked) emit('cleared')
    stats.value = updated; statsError.value = !updated
  } finally { working.value = false; confirm.value = undefined }
}
</script>
<template>
  <dialog
    ref="dialogEl"
    class="dialog"
    :closedby="lock ? 'none' : 'any'"
    aria-labelledby="settings-title"
    @cancel="onNativeCancel"
    @close="onNativeClose"
    @pointerdown="onBackdropPointerDown"
    @pointerup="onBackdropPointerUp"
  >
    <div class="line">
      <Settings2 /><h2 id="settings-title">设置与更新</h2><span class="spacer" />
      <button type="button" title="关闭" aria-label="关闭设置与更新" :disabled="lock" @click="dismiss"><X /></button>
    </div>
    <div class="settings-nav" role="tablist" aria-label="设置分类" @keydown="onTabKeydown">
      <button type="button" v-for="key in tabOrder" :id="'settings-tab-' + key" :key="key" role="tab"
        :aria-selected="tab === key" :tabindex="tab === key ? 0 : -1" :disabled="lock" @click="tab = key">{{ tabs[key] }}</button>
    </div>
    <div v-if="dialogError" class="dialog-error" role="alert">
      <span>{{ dialogError }}</span>
      <button type="button" title="关闭错误提示" aria-label="关闭错误提示" @click="dialogError = ''"><X /></button>
    </div>
    <div :id="'settings-panel-' + tab" :key="tab" role="tabpanel" :aria-labelledby="'settings-tab-' + tab" tabindex="0" class="dialog-body scroll">
      <template v-if="tab === 'general'">
        <label v-for="(label, k) in { outputDir: '导出目录', ffmpegPath: 'FFmpeg 程序' }" :key="k">{{ label }}
          <span class="line">
            <input v-model.trim="draft[k]" :disabled="lock" :placeholder="k === 'ffmpegPath' ? '自动查找系统 FFmpeg' : '选择文件夹'" />
            <button type="button" :disabled="lock" :title="'选择' + label" :aria-label="'选择' + label" @click="choosePath(k)"><FolderOpen /></button>
          </span>
        </label>
        <section class="updates">
          <div class="line">
            <strong>资源缓存</strong><span class="spacer" />
            <small>{{ stats ? size(stats.total) : statsError ? '无法统计占用' : '统计中…' }}</small>
          </div>
          <template v-if="stats">
            <small>原始包 {{ size(stats.bundles) }} · 已解包 {{ size(stats.unpacked) }} · 旧索引 {{ size(stats.old) }}</small>
            <div v-if="!confirm" class="line">
              <button type="button" class="border" :disabled="lock || loading || !(stats.bundles + stats.old)" @click="confirm = 'old'">清理旧索引与原始包</button>
              <button type="button" class="border" :disabled="lock || loading || !(stats.bundles + stats.old + stats.unpacked)" @click="confirm = 'all'">清空语音缓存</button>
            </div>
            <template v-else>
              <p>{{ confirm === 'all' ? '将删除全部原始包和已解包资源，之后需重新加载语音。' : '保留已解包语音，其他资源可能需要重新下载。' }}保留当前索引和导出作品。</p>
              <div class="line">
                <button type="button" class="border" :disabled="lock" @click="confirm = undefined">取消</button>
                <button type="button" class="primary" :disabled="lock || loading" @click="clean">确认清理 {{ size(stats.old + stats.bundles + (confirm === 'all' ? stats.unpacked : 0)) }}</button>
              </div>
            </template>
            <small v-if="stats.freed" role="status">已释放 {{ size(stats.freed) }}</small>
          </template>
        </section>
        <section class="updates">
          <div class="line">
            <div><strong>应用更新</strong><br /><small>Studio {{ info.shellVersion }}</small></div>
            <span class="spacer" />
            <button type="button" class="border" :disabled="checking || lock" @click="checkUpdate"><RefreshCw :class="{ spin: checking }" />{{ checking ? '检查中…' : '检查更新' }}</button>
          </div>
          <label class="auto-check"><input v-model="automatic" type="checkbox" :disabled="lock" />启动时检查 Studio 更新</label>
          <template v-if="release">
            <strong>发现 {{ release.version }} · {{ size(release.size) }}</strong>
            <p v-if="release.notes" class="release-notes">{{ release.notes }}</p>
            <button type="button" v-if="settingsChanged" class="border" :disabled="lock" @click="save(false)">先保存设置</button>
            <small v-else>将保留旧版程序备份。重启会丢失未导出的编辑，请先导出作品。</small>
            <button type="button" class="primary" :disabled="lock || checking || loading || settingsChanged" @click="restartWithUpdate"><Download />{{ installing ? '正在更新…' : '下载更新并重启' }}</button>
            <template v-if="installing">
              <progress :value="downloaded" :max="release.size" /><small>{{ size(downloaded) }} / {{ size(release.size) }}</small>
            </template>
          </template>
          <p v-if="updateMessage" role="status">{{ updateMessage }}</p>
          <button type="button" v-if="updateMessage.includes('发布页')" class="border" @click="invoke('open_project', { url: 'https://github.com/Yu-allegro/allegro-voice/releases' }).catch(reportError)">打开 GitHub 发布页</button>
        </section>
      </template>
      <template v-else-if="tab === 'sources'">
        <section class="source-status">
          <div class="line">
            <strong>{{ status?.ready ? (status.mode === 'local' ? '本地快照' : '日服公开数据') : '语音库尚未同步' }}</strong>
            <span class="spacer" />
            <small v-if="status?.versionSource">版本信息来自 {{ names[status.versionSource] }}</small>
          </div>
          <small v-if="status?.ready">主数据 {{ status.dataVersion || '未知' }}　·　游戏资源 {{ status.assetVersion || '未知' }}</small>
        </section>
        <section class="source-list">
          <div class="line"><h3>日服主数据</h3><button type="button" :disabled="lock || testing" @click="diagnose(true)">{{ testing ? '检测中…' : '立即测速' }}</button></div>
          <small v-if="report">最近同步 · 数据表 {{ report.actual.tables.map(origin).join('、') || '暂无记录' }} · 资源索引 {{ origin(report.actual.index) }} · 最近下载 {{ origin(report.actual.lastDownload) }}</small>
          <div class="asset-options">
            <label><input v-model="draft.manualMaster" name="masterMode" type="radio" :value="false" :disabled="lock" />自动测速择优（推荐）</label>
            <label><input v-model="draft.manualMaster" name="masterMode" type="radio" :value="true" :disabled="lock" />手动指定首选来源</label>
          </div>
          <p>提供版本信息、台词、角色与服装列表。保存后在下次同步时生效。获取失败时自动尝试其他来源，备用表须与当前版本匹配。</p>
          <label v-for="source in info.masterSources" :key="source.id" class="source-option">
            <input v-if="draft.manualMaster" v-model="draft.masterSource" type="radio" name="masterSource" :value="source.id" :disabled="lock" />
            <span v-else aria-hidden="true" />
            <span><strong>{{ names[source.id] }}</strong><code>{{ source.url }}</code></span>
            <small>{{ draft.manualMaster && draft.masterSource === source.id ? '首选 · ' : '' }}{{ latency(report?.measurements.masters, source.id) }}</small>
          </label>
        </section>
        <section class="source-list">
          <h3>游戏资源</h3>
          <p>提供语音、模型、动作和背景。优先使用已有缓存。自动模式下，一个服务不可用时会尝试另一个。保存后在下次获取资源时生效。</p>
          <div class="asset-options">
            <label v-for="(name, value) in { auto: '自动', official: '仅日服官方', moesekai: '仅 MoeSekai 镜像' }" :key="value">
              <input v-model="draft.assetSource" type="radio" name="assetSource" :value="value" :disabled="lock" />{{ name }}
            </label>
          </div>
          <div class="asset-host"><span>日服官方</span><small>{{ latency(report?.measurements.assets, 'official') }}</small></div>
          <div class="asset-host"><span>MoeSekai</span><small>{{ latency(report?.measurements.assets, 'moesekai') }}</small></div>
        </section>
        <section class="source-list">
          <h3>本地快照</h3>
          <label>快照目录
            <span class="line">
              <input v-model.trim="draft.localServerDir" :disabled="lock" placeholder="进阶可选：选择已准备好的本地快照目录" />
              <button type="button" :disabled="lock" title="选择快照目录" aria-label="选择快照目录" @click="choosePath('localServerDir')"><FolderOpen /></button>
            </span>
          </label>
          <p>进阶选项：本地快照需要自行准备并在此选择目录；正常使用无需配置，保持顶栏「日服公开数据」即可。保存后点顶栏「本地快照」载入，缺少的资源会自动从缓存或所选游戏资源服务补齐。</p>
        </section>
      </template>
      <AboutStudio v-else :version="info.shellVersion" @fail="reportError" />
    </div>
    <div v-if="tab !== 'about' || settingsChanged" class="line">
      <button type="button" @click="invoke('open_dir', { target: 'cache' }).catch(reportError)"><FolderOpen />打开缓存目录</button>
      <span class="spacer" />
      <button type="button" class="primary" :disabled="lock" @click="save()"><Check />保存设置</button>
    </div>
  </dialog>
</template>
