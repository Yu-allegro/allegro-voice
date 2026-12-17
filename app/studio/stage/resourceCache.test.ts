import { it, expect, vi } from 'vitest'
import { ResourceCache } from './resourceCache'

it('bounds count and size while preserving the displayed texture until swap', async () => {
  const release = vi.fn(async (_key: string) => {})
  const cache = new ResourceCache<number>(2, 10, release)
  const get = (k: string, size = 4, pin?: string) => cache.get(k, async () => size, v => v, pin)
  await get('a')
  await get('b')
  await get('a')
  await get('c')
  expect(release).toHaveBeenCalledWith('b')
  expect(cache.hits).toBe(1)
  await get('big', 12, 'c')
  expect(cache.bytes).toBe(16)
  await cache.trim('big')
  expect(cache.bytes).toBe(12)
  for (let i = 0; i < 1000; i++) {
    await get(String(i))
    expect(cache.bytes).toBeLessThanOrEqual(8)
  }
  await cache.clear()
  expect(cache.bytes).toBe(0)
  expect(release).toHaveBeenCalledTimes(1004)
})

it('retries rejected loads and skips oversized motion data', async () => {
  const cache = new ResourceCache<number>(1, 4)
  await expect(cache.get('a', async () => { throw Error('offline') }, v => v)).rejects.toThrow()
  expect(await cache.get('a', async () => 6, v => v)).toBe(6)
  expect(cache.bytes).toBe(0)
})

it('counts overlapping requests for one asset only once', async () => {
  const cache = new ResourceCache<number>(4, 20)
  const get = () => cache.get('same', async () => 5, v => v)
  await Promise.all([get(), get()])
  expect(cache.bytes).toBe(5)
})
