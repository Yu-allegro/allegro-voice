import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { usePlayer } from './player'
import type { PreparedEntry } from './lib/types'
import type { VoiceStageEngine } from './stage/VoiceStageEngine'

vi.mock('./native', () => ({ prepare: vi.fn() }))
vi.mock('vue', async (load) => ({ ...await load<typeof import('vue')>(), onBeforeUnmount: vi.fn() }))

const play = vi.fn()
beforeEach(() => {
  vi.stubGlobal('Audio', class {
    play = play
    load = vi.fn()
    removeAttribute = vi.fn()
    pause = vi.fn()
    currentTime = 0
  })
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
})
afterEach(() => {
  vi.unstubAllGlobals()
  play.mockReset()
})

function deferred() {
  let resolve!: () => void, reject!: (e: Error) => void
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

function fixture() {
  const error = vi.fn()
  const player = usePlayer(error)
  player.item.value = { lipSync: { durationSec: 3, fps: 60, rms: [0] } } as PreparedEntry
  return { player, error }
}

it('stop during pending audio start cannot resurrect the animation loop', async () => {
  const { player, error } = fixture()
  const started = deferred()
  play.mockReturnValue(started.promise)
  const pending = player.toggle()
  player.stop()
  started.resolve()
  await pending
  expect(error).not.toHaveBeenCalled()
  expect(player.playing.value).toBe(false)
  expect(requestAnimationFrame).not.toHaveBeenCalled()
})

it('a stale seek cannot resume playback during export or report an obsolete error', async () => {
  const { player, error } = fixture()
  const seek = deferred()
  player.engine.value = { seekTo: () => seek.promise } as unknown as VoiceStageEngine
  player.playing.value = true
  player.begin()
  player.seek(2)
  const ending = player.end()
  player.stop()
  seek.reject(Error('obsolete'))
  await ending
  expect(play).not.toHaveBeenCalled()
  expect(error).not.toHaveBeenCalled()
})

it('changing entries during loop reset never plays the new audio on the old clock', async () => {
  const { player } = fixture()
  const seek = deferred()
  player.engine.value = { seekTo: () => seek.promise } as unknown as VoiceStageEngine
  player.time.value = player.total.value
  const pending = player.toggle()
  player.clear()
  seek.resolve()
  await pending
  expect(play).not.toHaveBeenCalled()
})
