import { afterEach, expect, it, vi } from 'vitest'
import { encodeCanvas } from './canvasEncoder'

afterEach(() => vi.unstubAllGlobals())

it('limits the encoder queue and serializes delayed IPC writes', async () => {
  let maxQueue = 0, writes = 0, total = 0
  vi.stubGlobal('VideoFrame', class {
    constructor(_: unknown, public init: VideoFrameInit) {}
    close() {}
  })
  vi.stubGlobal('VideoEncoder', class extends EventTarget {
    encodeQueueSize = 0
    constructor(private sink: VideoEncoderInit) { super() }
    configure() {}
    close() {}
    encode(frame: { init: VideoFrameInit }) {
      maxQueue = Math.max(maxQueue, ++this.encodeQueueSize)
      queueMicrotask(() => {
        this.sink.output({ timestamp: frame.init.timestamp, byteLength: 1, copyTo() {} } as unknown as EncodedVideoChunk)
        this.encodeQueueSize--
        this.dispatchEvent(new Event('dequeue'))
      })
    }
    async flush() { await Promise.resolve() }
  })
  await encodeCanvas({} as HTMLCanvasElement, { framerate: 60, codec: 'test', width: 64, height: 64 },
    61, vi.fn(), () => false, async (_, count) => {
      expect(++writes).toBe(1)
      await new Promise(resolve => setTimeout(resolve, 1))
      total += count
      writes--
    }, vi.fn())
  expect(maxQueue).toBe(8)
  expect(total).toBe(61)
  expect(writes).toBe(0)
})

function encoder(fault?: 'drop' | 'reorder') {
  const flush = vi.fn()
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
    flush = flush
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
  return { flush, run, timestamps, durations, send, close, release }
}

it('uses an absolute microsecond clock across writes and closes every submitted frame', async () => {
  const { flush, run, timestamps, durations, send, close, release } = encoder()
  await run()
  expect(flush).toHaveBeenCalledOnce()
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
