import { createApp } from 'vue'
import Studio from './Studio.vue'
import { invoke, type Info } from './native'
import './studio.css'
async function start() {
  const info = await invoke<Info>('app_info')
  const app = createApp(Studio, { info })
  app.config.errorHandler = (e) => {
    console.error(e)
    if (info.smoke) void invoke('smoke_result', { report: { ok: false, error: String(e) } }).catch(console.error)
  }
  app.mount('#root')
}
start().catch((e) => {
  document.getElementById('root')!.textContent = String(e)
})
