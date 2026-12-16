import { ref, watch } from 'vue'
import { invoke, downloadChannel } from './native'

type Release = { version: string; notes: string; size: number; digest: string }
export function useUpdates() {
  const release = ref<Release>()
  const downloaded = ref(0)
  const checking = ref(false)
  const installing = ref(false)
  const message = ref('')
  const automatic = ref(localStorage.checkStudioUpdates === 'true')
  watch(automatic, (value) => (localStorage.checkStudioUpdates = String(value)))
  async function checkUpdate() {
    if (checking.value || installing.value) return
    checking.value = true
    release.value = undefined
    message.value = ''
    try {
      release.value = (await invoke<Release | null>('check_update')) ?? undefined
      if (!release.value) message.value = '暂未发现更新版本。'
    } catch (err) {
      message.value = String(err)
    } finally {
      checking.value = false
    }
  }
  async function installUpdate() {
    const next = release.value
    if (!next || checking.value || installing.value) return
    installing.value = true
    downloaded.value = 0
    message.value = '正在下载并校验更新包，完成后将自动重启…'
    try {
      await invoke('install_update', { version: next.version, digest: next.digest,
        progress: downloadChannel(bytes => { downloaded.value = bytes }),
      })
    } catch (err) {
      installing.value = false
      message.value = String(err)
    }
  }
  return { downloaded, release, checking, installing, message, automatic, checkUpdate, installUpdate }
}
