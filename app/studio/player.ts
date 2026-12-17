import { ref, shallowRef, computed, onBeforeUnmount } from 'vue'
import type { PreparedEntry, VoiceEntry } from './lib/types'
import type { VoiceStageEngine } from './stage/VoiceStageEngine'
import { previewTime } from './lib/timeline'
import { prepare } from './native'

export function usePlayer(error: (message: unknown) => void) {
  const host = ref<HTMLDivElement>(),
    engine = shallowRef<VoiceStageEngine>(),
    item = shallowRef<PreparedEntry>()
  const audio = new Audio(),
    loading = ref(false),
    playing = ref(false),
    loop = ref(false),
    tail = ref(5),
    time = ref(0)
  const total = computed(() => Math.max(0.5, (item.value?.lipSync.durationSec || 0) + tail.value))
  let seq = 0,
    transport = 0,
    frame = 0,
    last = 0,
    resume = false,
    url = '',
    seekFrame = 0
  function stop() {
    transport++
    resume = false
    playing.value = false
    audio.pause()
    cancelAnimationFrame(frame)
    cancelAnimationFrame(seekFrame)
  }
  function clear() {
    seq++
    resume = false
    stop()
    time.value = 0
    item.value = undefined
    loading.value = false
    URL.revokeObjectURL(url)
    audio.removeAttribute('src')
    audio.load()
    url = ''
  }
  function tick(now: number) {
    if (!playing.value || !item.value) return
    const next = previewTime(
      time.value,
      Math.max(0, (now - last) / 1000),
      total.value,
      item.value.lipSync.durationSec,
      audio,
    )
    last = now
    if (next > time.value) engine.value?.stepAt(next, next - time.value, item.value.lipSync)
    time.value = next
    if (next >= total.value) {
      stop()
      if (loop.value) void toggle().catch(error)
      return
    }
    frame = requestAnimationFrame(tick)
  }
  async function toggle() {
    if (playing.value) {
      stop()
      return
    }
    const p = item.value
    if (!p) return
    const turn = ++transport
    resume = false
    if (time.value >= total.value) {
      time.value = 0
      try {
        await engine.value?.seekTo(0)
      } catch (e) {
        if (turn === transport) error(e)
        return
      }
      if (turn !== transport) return
    }
    audio.currentTime = Math.min(time.value, p.lipSync.durationSec)
    if (time.value < p.lipSync.durationSec) {
      try {
        await audio.play()
      } catch (e) {
        if (turn === transport) error(e)
        return
      }
    }
    if (turn !== transport) return
    playing.value = true
    last = performance.now()
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(tick)
  }
  function begin() {
    const wasPlaying = playing.value || resume
    stop()
    resume = wasPlaying
  }
  function seek(t: number) {
    if (playing.value) begin()
    const turn = ++transport
    time.value = Math.max(0, Math.min(total.value, t))
    cancelAnimationFrame(seekFrame)
    seekFrame = requestAnimationFrame(() => void engine.value?.seekTo(time.value).catch((e) => {
      if (turn === transport) error(e)
    }))
  }
  async function end() {
    const turn = ++transport
    cancelAnimationFrame(seekFrame)
    try {
      await engine.value?.seekTo(time.value)
    } catch (err) {
      if (turn !== transport) return
      resume = false
      error(err)
      return
    }
    if (turn !== transport) return
    const restart = resume && !playing.value && time.value < total.value
    resume = false
    if (restart) await toggle()
  }
  async function ensureStage() {
    const { VoiceStageEngine } = await import('./stage/VoiceStageEngine')
    if (!host.value) throw Error('舞台已关闭')
    return engine.value ??= new VoiceStageEngine(host.value)
  }
  async function load(entry: VoiceEntry, costume = '', play = true) {
    clear()
    const mine = seq
    loading.value = true
    try {
      const [p, stage] = await Promise.all([prepare(entry.id, costume), ensureStage()])
      if (mine !== seq) return
      const [wave] = await Promise.all([
        fetch(p.voiceUrl).then((response) => {
          if (!response.ok) throw Error(`读取语音 ${entry.id} 失败，请重新缓存该语音`)
          return response.blob()
        }),
        stage.loadEntry(p),
      ])
      if (mine !== seq) return
      url = URL.createObjectURL(wave)
      audio.src = url
      item.value = p
      if (play) await toggle()
    } catch (e) {
      if (mine === seq) error(e)
    } finally {
      if (mine === seq) loading.value = false
    }
  }
  onBeforeUnmount(() => {
    clear()
    engine.value?.destroy()
  })
  return {
    host,
    ensureStage,
    engine,
    item,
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
    end,
    begin,
    load,
    clear,
  }
}
