import { expect, it, vi } from 'vitest'
import { streamFrames } from './rawFrames'

const slots = (): [Uint8Array, Uint8Array] => [new Uint8Array(4), new Uint8Array(4)]

it('streams 1,000 frames in order with two slots and one outstanding pipe write', async () => {
  const pair = slots()
  let sent = 0, writing: Uint8Array | undefined
  const progress = vi.fn()
  await streamFrames(pair, 1000, (index, target) => {
    expect(target).toBe(pair[index % 2])
    expect(target).not.toBe(writing)
    new DataView(target.buffer).setUint32(0, index)
  }, async (bytes, count) => {
    expect(count).toBe(1)
    expect(writing).toBeUndefined()
    writing = bytes
    await Promise.resolve()
    expect(new DataView(bytes.buffer).getUint32(0)).toBe(sent++)
    writing = undefined
  }, () => false, progress)
  expect(sent).toBe(1000)
  expect(progress).toHaveBeenLastCalledWith(1000, 1000)
})

it('drains the pending write when cancellation interrupts rendering', async () => {
  let stop = false, drained = false
  const sent = vi.fn(async () => {
    await Promise.resolve()
    drained = true
  })
  await streamFrames(slots(), 50, (i) => { stop = i === 1 }, sent, () => stop, vi.fn())
  expect(drained).toBe(true)
  expect(sent).toHaveBeenCalledOnce()
})

it('stops after a failed write and reports no phantom progress', async () => {
  const progress = vi.fn()
  const write = vi.fn(async () => { throw Error('closed') })
  await expect(streamFrames(slots(), 3, vi.fn(), write, () => false, progress)).rejects.toThrow('closed')
  expect(write).toHaveBeenCalledOnce()
  expect(progress).not.toHaveBeenCalled()
})
