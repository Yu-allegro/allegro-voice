<script setup lang="ts">
import { ref } from 'vue'
import { ArrowLeft, ExternalLink, BookOpen } from 'lucide-vue-next'
import { invoke } from './native'
import projects from './lib/projects.json'
import license from '../../LICENSE?raw'
import notices from '../../THIRD_PARTY_NOTICES.md?raw'
import vue from '../node_modules/vue/LICENSE?raw'
import pixi from '../node_modules/pixi.js/LICENSE?raw'
import live2dDisplay from '../node_modules/@sekai-world/pixi-live2d-display-mulmotion/LICENSE?raw'
import lucide from '../node_modules/lucide-vue-next/LICENSE?raw'
import zip from '../node_modules/adm-zip/LICENSE?raw'

defineProps<{ version: string }>()
const emit = defineEmits<{ fail: [error: unknown] }>()
const [studio, ...dependencies] = projects
const groups = [...new Set(dependencies.map(p => p.section))]
const documents = [
  ['Studio · MIT', license], ['第三方声明', notices], ['Vue', vue], ['PixiJS', pixi],
  ['Live2D Display', live2dDisplay], ['Lucide', lucide], ['adm-zip', zip],
]
const reading = ref(false)
const selected = ref(0)
const open = (url: string) => invoke('open_project', { url }).catch(e => emit('fail', e))
</script>
<template>
  <div v-if="!reading" class="credits">
    <div class="line identity">
      <img class="mark" src="../build/icon.png" alt="" />
      <div>
        <strong>{{ studio.name }} {{ version }}</strong>
        <small>{{ studio.role }} · {{ studio.license }}</small>
      </div>
      <span class="spacer" />
      <button class="border" @click="open(studio.url)"><ExternalLink />GitHub</button>
      <button class="border" @click="reading = true"><BookOpen />许可全文</button>
    </div>
    <p>非官方爱好者项目，仅供个人学习和非商业使用。MIT 许可仅适用于本项目原创代码，游戏素材、字体和第三方组件遵循各自的许可。</p>
    <section v-for="section in groups" :key="section">
      <h3>{{ section }}</h3>
      <div v-for="project in dependencies.filter(p => p.section === section)" :key="project.name" class="credit-row">
        <div>
          <strong>{{ project.name }}</strong><span class="license-tag">{{ project.license }}</span>
          <small>{{ project.role }}</small>
        </div>
        <button v-if="project.url" :title="project.url" :aria-label="'打开 ' + project.name + ' 项目链接'"
          @click="open(project.url)"><ExternalLink />{{ project.url.startsWith('https://github.com/') ? 'GitHub' : '官网' }}</button>
      </div>
    </section>
  </div>
  <div v-else class="licenses">
    <div class="line">
      <button @click="reading = false"><ArrowLeft />项目与资源</button>
      <span class="spacer" />
      <select v-model="selected" aria-label="选择许可文档">
        <option v-for="([name], index) of documents" :value="index" :key="name">{{ name }}</option>
      </select>
    </div>
    <pre class="scroll" :key="selected" tabindex="0">{{ documents[selected][1] }}</pre>
  </div>
</template>
<style scoped>
.credits, .licenses { display: grid; gap: 16px; }
.identity strong { font-size: 16px; }
.identity .mark { width: 46px; height: 46px; }
small { display: block; margin-top: 3px; }
p { color: var(--muted); }
.credit-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 0;
  border-bottom: 1px solid var(--line);
  user-select: text;
}
.credit-row:last-child { border: 0; padding-bottom: 0; }
.credit-row button { font-size: 12px; }
.license-tag {
  margin-left: 8px;
  color: var(--muted);
  background: var(--field);
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 11px;
  white-space: nowrap;
}
pre {
  margin: 0;
  background: var(--field);
  border-radius: 10px;
  padding: 16px;
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
  max-height: min(405px, 48vh);
  font: 13px/1.65 Consolas, monospace;
}
</style>
