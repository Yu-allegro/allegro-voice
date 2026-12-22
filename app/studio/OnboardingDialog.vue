<script setup lang="ts">
import { onMounted, ref } from 'vue'
import {
  ArrowLeft, ArrowRight, AudioLines, BookOpen, Check, Clapperboard,
  CloudDownload, Download, FolderOpen, MessageSquareText, SlidersHorizontal, Sparkles, X,
} from 'lucide-vue-next'
import { ONBOARDING_STEP_COUNT, clampOnboardingStep } from './onboarding'

const props = defineProps<{ hasLocalSnapshot: boolean; sourceMode?: 'public' | 'local' }>()
const emit = defineEmits<{ close: []; openSources: [] }>()

const stepTitles = ['1. 选择数据来源', '2. 试听与构图', '3. 换装与导出'] as const
const guideSteps = [
  {
    heading: '浏览语音库与试听舞台',
    lead: '三步完成选角、试听与构图调整，所见即导出画面。',
    items: [
      { icon: AudioLines, title: '左侧语音库挑选分组', desc: '可在「生日 / 纪念」与「日常 / 季节」分类间切换，支持按角色、台词或编号搜索，也可收藏常用分组。' },
      { icon: MessageSquareText, title: '下方台词列表即时预览', desc: '点击任意台词即可加载对应角色模型、动作、表情与语音；需要批量处理时可点「缓存整组」提前离线保存。' },
      { icon: SlidersHorizontal, title: '舞台交互与快捷键', desc: '在舞台上滚轮缩放、鼠标拖拽位置、双击重置构图；按空格键播放或暂停，按上下方向键切换台词。' },
    ],
  },
  {
    heading: '定制画面与导出视频',
    lead: '支持一键单条导出，或对整组台词批量渲染透明背景素材。',
    items: [
      { icon: Sparkles, title: '切换服装、背景与台词气泡', desc: '在右侧面板可更换角色服装、选择默认舞台/纯色绿蓝幕/透明通道或自定义背景图片，并微调气泡文案。' },
      { icon: Clapperboard, title: '多种视频格式适配剪辑', desc: '支持导出常规 MP4，或带透明通道的 WebM / MOV 素材，方便直接拖入剪辑软件合成。' },
      { icon: Download, title: '单条或整组导出', desc: '点击右下角「导出当前视频」或「导出整组」即可开始渲染，右侧底部可随时打开视频输出目录。' },
    ],
  },
] as const

const step = ref(0), dialogEl = ref<HTMLDialogElement>()
const go = (next: number) => { step.value = clampOnboardingStep(next) }
const dismiss = () => dialogEl.value?.close()
const openSourcesConfig = () => dialogEl.value?.close('sources')
function onNativeClose() {
  const dlg = dialogEl.value, reason = dlg?.returnValue ?? ''
  if (dlg) dlg.returnValue = ''
  if (reason === 'sources') emit('openSources')
  else emit('close')
}
onMounted(() => {
  const dlg = dialogEl.value
  if (dlg && !dlg.open && typeof dlg.showModal === 'function') dlg.showModal()
})
</script>
<template>
  <dialog ref="dialogEl" class="onboarding-dialog" closedby="any" aria-labelledby="onboarding-title" @close="onNativeClose" @click.self="dismiss">
    <div class="line onboarding-head">
      <BookOpen /><h1 id="onboarding-title">快速上手</h1>
      <span class="guide-progress">第 {{ step + 1 }} / {{ ONBOARDING_STEP_COUNT }} 步</span>
      <span class="spacer" />
      <button type="button" title="关闭引导" aria-label="关闭引导" @click="dismiss"><X /></button>
    </div>
    <nav class="onboarding-steps" aria-label="引导步骤">
      <button v-for="(label, idx) in stepTitles" :key="label" type="button"
        :aria-current="step === idx ? 'step' : undefined" :class="{ active: step === idx }" @click="go(idx)">{{ label }}</button>
    </nav>
    <div class="onboarding-panel">
      <template v-if="step === 0">
        <h2 class="guide-heading">数据来源怎么选？</h2>
        <p class="guide-lead">正常使用无需额外配置，保持默认的「日服公开数据」即可直接同步并播放全部角色语音与 Live2D 演出。</p>
        <div class="guide-compare">
          <div class="guide-option recommended">
            <div class="guide-icon"><CloudDownload /></div>
            <div class="guide-copy">
              <div class="guide-title-row"><strong>日服公开数据</strong><span class="guide-tag">推荐 · 开箱即用</span><span v-if="props.sourceMode !== 'local'" class="guide-state">当前使用中</span></div>
              <p>默认启用。点击顶栏「同步数据」即可自动获取最新主数据、模型与动作，并缓存在本地。</p>
            </div>
          </div>
          <div class="guide-option">
            <div class="guide-icon"><FolderOpen /></div>
            <div class="guide-copy">
              <div class="guide-title-row"><strong>本地快照</strong><span class="guide-tag muted">进阶 · 需自行配置</span><span v-if="props.hasLocalSnapshot" class="guide-state">已配置目录</span></div>
              <p>仅适用于已自行准备好离线数据副本的用户；需先在「数据来源」中指定快照目录后才可切换，否则请直接使用日服公开数据。</p>
            </div>
          </div>
        </div>
        <div class="guide-note">
          <span>如需切换公开数据线路或配置本地快照目录，可随时点击顶栏「数据来源」。</span>
          <button type="button" class="guide-inline-link" @click="openSourcesConfig">去配置数据来源</button>
        </div>
      </template>
      <template v-else>
        <h2 class="guide-heading">{{ guideSteps[step - 1].heading }}</h2>
        <p class="guide-lead">{{ guideSteps[step - 1].lead }}</p>
        <div class="guide-list">
          <div v-for="item in guideSteps[step - 1].items" :key="item.title" class="guide-item">
            <div class="guide-icon"><component :is="item.icon" /></div>
            <div class="guide-copy"><strong>{{ item.title }}</strong><p>{{ item.desc }}</p></div>
          </div>
        </div>
      </template>
    </div>
    <div class="line guide-footer">
      <button v-if="step < ONBOARDING_STEP_COUNT - 1" type="button" class="guide-skip" @click="dismiss">跳过引导</button>
      <small v-else>可随时从顶栏帮助按钮重新打开本引导</small>
      <span class="spacer" />
      <button v-if="step > 0" type="button" class="border" @click="go(step - 1)"><ArrowLeft />上一步</button>
      <button v-if="step < ONBOARDING_STEP_COUNT - 1" type="button" class="primary" autofocus @click="go(step + 1)">下一步<ArrowRight /></button>
      <button v-else type="button" class="primary" autofocus @click="dismiss"><Check />开始使用</button>
    </div>
  </dialog>
</template>
