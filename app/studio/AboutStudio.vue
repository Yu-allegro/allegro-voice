<script setup lang="ts">
import { ref, watch } from 'vue'
import { ArrowLeft, ExternalLink, BookOpen } from 'lucide-vue-next'
import { invoke } from './native'
import projects from './lib/projects.json'

defineProps<{ version: string }>()
const emit = defineEmits<{ fail: [error: unknown] }>()
const [studio, ...dependencies] = projects
const groups = [...new Set(dependencies.map(p => p.section))]
const docLoaders: [string, () => Promise<{ default: string }>][] = [
  ['Studio · MIT', () => import('../../LICENSE?raw')],
  ['第三方声明', () => import('../../THIRD_PARTY_NOTICES.md?raw')],
  ['Vue', () => import('../node_modules/vue/LICENSE?raw')],
  ['PixiJS', () => import('../node_modules/pixi.js/LICENSE?raw')],
  ['Live2D Display', () => import('../node_modules/@sekai-world/pixi-live2d-display-mulmotion/LICENSE?raw')],
  ['Lucide', () => import('../node_modules/lucide-vue-next/LICENSE?raw')],
  ['adm-zip', () => import('../node_modules/adm-zip/LICENSE?raw')],
]
const reading = ref(false), selected = ref(0), content = ref('正在读取许可文档…')
watch([reading, selected], async ([open, idx]) => {
  if (!open) return
  content.value = '正在读取许可文档…'
  try { content.value = (await docLoaders[idx][1]()).default }
  catch (e) { content.value = '读取失败：' + String(e) }
})
const open = (url: string) => invoke('open_project', { url }).catch(e => emit('fail', e))
</script>
<template>
  <div v-if="!reading" class="credits">
    <div class="line identity">
      <img class="mark" src="../build/icon.png" alt="" />
      <div><strong>{{ studio.name }} {{ version }}</strong><small>{{ studio.role }} · {{ studio.license }}</small></div>
      <span class="spacer" />
      <button class="border" @click="open(studio.url)"><ExternalLink />GitHub</button>
      <button class="border" @click="reading = true"><BookOpen />许可全文</button>
    </div>
    <p>非官方爱好者项目，仅供个人学习和非商业使用。MIT 许可仅适用于本项目原创代码，游戏素材、字体和第三方组件遵循各自的许可。</p>
    <section v-for="section in groups" :key="section">
      <h3>{{ section }}</h3>
      <div v-for="p in dependencies.filter(x => x.section === section)" :key="p.name" class="credit-row">
        <div><strong>{{ p.name }}</strong><span class="license-tag">{{ p.license }}</span><small>{{ p.role }}</small></div>
        <button v-if="p.url" :title="p.url" :aria-label="'打开 ' + p.name + ' 项目链接'" @click="open(p.url)">
          <ExternalLink />{{ p.url.startsWith('https://github.com/') ? 'GitHub' : '官网' }}
        </button>
      </div>
    </section>
  </div>
  <div v-else class="licenses">
    <div class="line">
      <button @click="reading = false"><ArrowLeft />项目与资源</button><span class="spacer" />
      <select v-model="selected" aria-label="选择许可文档">
        <option v-for="([name], i) of docLoaders" :key="name" :value="i">{{ name }}</option>
      </select>
    </div>
    <pre class="scroll" :key="selected" tabindex="0">{{ content }}</pre>
  </div>
</template>
