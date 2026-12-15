import { expect, it } from 'vitest'
import { resumeIndex, type Checkpoint } from './batch'
import type { VoiceGroup } from './types'

it('offers only the first unfinished position in the same ordered batch', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => i + 1)
  const group = { key: 'g', entries: ids.map(id => ({ id })) } as VoiceGroup
  const last: Checkpoint = { key: 'g', format: 'mp4', version: '1', directory: 'test', ids, next: 999 }
  const resume = (change: Partial<Checkpoint>) =>
    resumeIndex({ ...last, ...change }, group, 'test', 'mp4', '1')
  expect(resume({})).toBe(999)
  for (const next of [-1, 0, 0.5, 1000, 1001, NaN]) expect(resume({ next })).toBe(0)
  expect(resume({ ids: [...ids].reverse() })).toBe(0)
  expect(resume({ ids: ids.slice(1) })).toBe(0)
  expect(resume({ format: 'mov_alpha' })).toBe(0)
  expect(resume({ version: '2' })).toBe(0)
  expect(resume({ key: 'other' })).toBe(0)
  expect(resume({ directory: 'other' })).toBe(0)
})
