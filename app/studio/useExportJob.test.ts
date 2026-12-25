import { beforeEach, expect, it, vi } from 'vitest'
import { ref, shallowRef } from 'vue'
import { useExportJob } from './useExportJob'
import type { CatalogData, PreparedEntry, VoiceGroup } from './lib/types'
import type { usePlayer } from './player'
import type { Info } from './native'

const { call, prepare, render } = vi.hoisted(() => ({ call: vi.fn(), prepare: vi.fn(), render: vi.fn() }))
vi.mock('./native', () => ({ call, prepare, render, join: (a: string, b: string) => a + '/' + b, ext: () => 'mp4' }))
const entries = [1, 2, 3].map(id => ({ id, characterName: 'Test', serif: 'Text' }))
const prepared = (id: number) => ({ entry: entries[id - 1] })
function fixture() {
  const stage = { beginBatch: vi.fn(), batchStats: vi.fn(), endBatch: vi.fn(), loadEntry: vi.fn() }
  const player = {
    item: shallowRef<PreparedEntry>(), engine: shallowRef(), stop: vi.fn(), loading: ref(false),
    tail: ref(1), ensureStage: vi.fn(async () => stage),
  } as unknown as ReturnType<typeof usePlayer>
  const customHash = ref<string>()
  const ctx = {
    info: { checkpoint: null } as Info, player, customHash, busy: ref(''), right: ref(false), lock: ref(false),
    group: shallowRef({ key: 'group', entries } as VoiceGroup),
    data: shallowRef({ status: { dataVersion: '2' } } as CatalogData),
    cfg: ref({ manualMaster: false, masterSource: 'moesekai' as const, assetSource: 'auto' as const, outputDir: 'out', ffmpegPath: '', localServerDir: '' }), cached: ref(new Set<number>()),
    visual: ref({ viewport: { width: 1920, height: 1080 }, bgPreset: 'archive' as const,
      zoom: 1, offsetX: 0, offsetY: 0, bubbleText: '', showBubble: true, customBgDataUrl: null }),
    options: { format: 'mp4' as const, fps: 60, hardware: false }, tell: vi.fn(),
  }
  return { ...useExportJob(ctx), ctx }
}

const sample = { encoder: 'copy', timing: { draw: 11, read: 2, send: 4, pipeline: 23, finish: 5 } }
beforeEach(() => {
  call.mockReset().mockResolvedValue(0)
  prepare.mockReset().mockImplementation(async id => prepared(id))
  render.mockReset().mockResolvedValue(sample)
})

it('exports without a loaded preview and retries only failed indices with the saved settings', async () => {
  const { ctx, job, failures, resumeAt, changes } = fixture()
  prepare.mockResolvedValueOnce(prepared(1)).mockRejectedValueOnce(Error('offline'))
  render.mockImplementationOnce(async () => { expect(prepare).toHaveBeenCalledWith(2); return sample })
  expect(await job('all')).toBe(2)
  expect(failures.value).toEqual(['2 · Test · Error: offline'])
  expect(resumeAt.value).toBe(3)
  expect(render.mock.calls.map(c => c[1].entry.id)).toEqual([1, 3])
  ctx.player.tail.value = 15
  ctx.options.fps = 30
  expect(changes.value).toEqual(['帧率', '尾延'])
  expect(await job('all', resumeAt.value)).toBe(3)
  expect(render.mock.calls[2][1].entry.id).toBe(2)
  expect(render.mock.calls[2][3]).toMatchObject({ tail: 1, fps: 60 })
  expect(resumeAt.value).toBe(0)
  expect(call).toHaveBeenLastCalledWith('checkpoint', { checkpoint: null })
})

it('cancels during rendering without advancing the checkpoint or reporting an abandoned prefetch', async () => {
  const { job, cancelJob, resumeAt, failures } = fixture()
  prepare.mockResolvedValueOnce(prepared(1)).mockRejectedValueOnce(Error('unused'))
  render.mockImplementationOnce(async () => { cancelJob(); throw Error('cancelled') })
  expect(await job('all')).toBe(0)
  expect(resumeAt.value).toBe(0)
  expect(failures.value).toHaveLength(0)
})

it('keeps a failed final rename pending across cancellation', async () => {
  const { job, cancelJob, resumeAt, resumeLabel } = fixture()
  render.mockRejectedValueOnce(Error('rename')).mockImplementationOnce(async () => { cancelJob(); throw Error('cancelled') })
  expect(await job('all')).toBe(0)
  expect(resumeAt.value).toBe(1)
  expect(resumeLabel.value).toContain('重试 1 条')
  expect(await job('all', 1)).toBe(3)
  expect(render.mock.calls.map(c => c[1].entry.id)).toEqual([1, 2, 1, 2, 3])
})

it('caches three at a time and counts failures', async () => {
  const { job, ctx, progress, failures } = fixture()
  prepare.mockResolvedValueOnce(prepared(1)).mockRejectedValueOnce(Error('offline'))
  const result = job('cache')
  expect(prepare).toHaveBeenCalledTimes(3)
  expect(await result).toBe(2)
  expect(progress.value).toBe(1)
  expect(failures.value).toEqual(['2 · Test · Error: offline'])
  expect([...ctx.cached.value]).toEqual([1, 3])
})

it('drains in-flight cache requests without scheduling more after cancellation', async () => {
  const { job, ctx, cancelJob, progress } = fixture()
  const g = ctx.group.value
  ctx.group.value = { ...g, entries: [...g.entries, { ...g.entries[0], id: 4 }] }
  const result = job('cache')
  expect(prepare).toHaveBeenCalledTimes(3)
  cancelJob()
  expect(await result).toBe(3)
  expect(progress.value).toBe(0.75)
  expect(prepare).toHaveBeenCalledTimes(3)
})

it('reports only the current run and drains cancellation before retry', async () => {
  const { job, cancelJob, report } = fixture()
  render.mockImplementationOnce(async () => {
    cancelJob()
    expect(await job('all')).toBeUndefined()
    throw Error('cancelled')
  })
  expect(await job('all')).toBe(0)
  expect(report.value).toContain('已停止')
  expect(await job('all')).toBe(3)
  expect(report.value).toContain('成功 3 条')
  expect(report.value).toContain('绘制 11 毫秒')
  expect(report.value).not.toContain('已停止')
})

it('drains in-flight batch prefetch before exiting on cancel and skips checkpoint on empty group', async () => {
  const { job, ctx, cancelJob } = fixture()
  let prefetchFinished = false
  let releasePrefetch!: () => void
  const secondGate = new Promise<void>(r => { releasePrefetch = r })
  prepare.mockImplementation(async (id: number) => {
    if (id === 2) {
      await secondGate
      prefetchFinished = true
    }
    return prepared(id)
  })
  render.mockImplementationOnce(async () => {
    cancelJob()
    setTimeout(() => releasePrefetch(), 20)
    throw Error('cancelled')
  })
  await job('all')
  expect(prefetchFinished).toBe(true)

  call.mockClear()
  ctx.group.value = { key: 'empty', entries: [] } as unknown as VoiceGroup
  await job('all')
  expect(call).not.toHaveBeenCalledWith('checkpoint', expect.anything())
})
