import { afterEach, expect, it, vi } from 'vitest'
import { encodeCanvas } from './canvasEncoder'

afterEach(() => vi.unstubAllGlobals())

function encoder(fault?: 'drop' | 'reorder') {
  const timestamps: number[] = [], durations: number[] = [], close = vi.fn(), release = vi.fn()
  vi.stubGlobal('VideoFrame', class {
    close = release
    constructor(_: unknown, init: VideoFrameInit) {
      timestamps.push(init.timestamp!)
      durations.push(init.duration!)
    }
  })
  vi.stubGlobal('VideoEncoder', class {
    close = close
    configure() {}
    flush() {}
    constructor(private sink: VideoEncoderInit) {}
    encode() {
      if (fault === 'drop' && timestamps.length === 2) return
      this.sink.output({
        timestamp: fault === 'reorder' ? 0 : timestamps.at(-1),
        byteLength: 1, copyTo() {},
      } as unknown as EncodedVideoChunk)
    }
  })
  const send = vi.fn(async () => {})
  const run = () => encodeCanvas({} as HTMLCanvasElement, {
    framerate: 60, codec: 'avc1.64002a', width: 64, height: 64,
  }, 61, vi.fn(), () => false, send, vi.fn())
  return { run, timestamps, durations, send, close, release }
}

it('uses an absolute microsecond clock across flushes and closes every submitted frame', async () => {
  const { run, timestamps, durations, send, close, release } = encoder()
  await run()
  expect(timestamps[60]).toBe(1_000_000)
  for (let i = 0; i < 60; i++) expect(timestamps[i] + durations[i]).toBe(timestamps[i + 1])
  expect(send).toHaveBeenCalledTimes(6)
  expect(release).toHaveBeenCalledTimes(61)
  expect(close).toHaveBeenCalledOnce()
})

it.each(['drop', 'reorder'] as const)('rejects a driver %s before sending a broken batch', async fault => {
  const { run, send, close, release } = encoder(fault)
  await expect(run()).rejects.toThrow('显卡未返回全部画面')
  expect(send).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledTimes(12)
  expect(close).toHaveBeenCalledOnce()
})
