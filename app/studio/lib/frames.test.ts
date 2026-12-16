import { expect, it } from 'vitest'
import { frameId, frames } from './frames'

it('migrates all old indices independently of display order', () => {
  expect(['0', '1', '2', '3', '4'].map(frameId)).toEqual([
    'landscape_1080p', 'landscape_2k', 'landscape_4k', 'portrait_970', 'birthday_16_25',
  ])
  for (const f of frames) expect(frameId(f.id)).toBe(f.id)
  expect(frameId('invalid')).toBe('landscape_1080p')
  expect(frames.find(f => f.id === 'portrait_1080p')).toMatchObject({ width: 1080, height: 1920 })
})
