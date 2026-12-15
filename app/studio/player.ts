import { ref, shallowRef, computed, onBeforeUnmount } from 'vue'
import type { PreparedEntry, VoiceEntry } from '../src/lib/types'
import { VoiceStageEngine } from '../src/stage/VoiceStageEngine'
import { previewTime } from '../src/lib/timeline'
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
    frame = 0,
    last = 0,
    resume = false,
    url = '',
    seekFrame = 0
  function stop() {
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
      if (loop.value) void toggle()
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
    if (time.value >= total.value) {
      time.value = 0
      await engine.value?.seekTo(0)
    }
    audio.currentTime = Math.min(time.value, p.lipSync.durationSec)
    if (time.value < p.lipSync.durationSec) {
      try {
        await audio.play()
      } catch (e) {
        if (item.value === p) error(e)
        return
      }
    }
    if (item.value !== p) return
    playing.value = true
    last = performance.now()
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(tick)
  }
  function begin() {
    resume = playing.value
    stop()
  }
  function seek(t: number) {
    if (playing.value) begin()
    time.value = Math.max(0, Math.min(total.value, t))
    cancelAnimationFrame(seekFrame)
    seekFrame = requestAnimationFrame(() => void engine.value?.seekTo(time.value).catch(error))
  }
  async function end() {
    cancelAnimationFrame(seekFrame)
    try {
      await engine.value?.seekTo(time.value)
    } catch (err) {
      resume = false
      error(err)
      return
    }
    if (resume && !playing.value && time.value < total.value) await toggle()
    resume = false
  }
  async function load(entry: VoiceEntry, costume = '', play = true) {
    clear()
    const mine = seq
    loading.value = true
    try {
      const p = await prepare(entry.id, costume)
      if (mine !== seq) return
      const response = await fetch(p.voiceUrl)
      if (!response.ok) throw Error('读取语音失败')
      const wave = await response.blob()
      if (mine !== seq) return
      if (!engine.value) engine.value = new VoiceStageEngine(host.value!)
      await engine.value.loadEntry(p)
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
