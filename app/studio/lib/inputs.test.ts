import { expect, it } from 'vitest'
import { normalizeTail, sanitizeFileName } from './inputs'

it('normalizes invalid, fractional and out-of-range tail inputs', () => {
  expect([NaN, Infinity, -1, 0.5, 120].map(v => normalizeTail(v, 5))).toEqual([5,5,0,0.5,60])
})

it.each([
  ['  a:/b\\?*..\n ', 'a__b___.._'], ['  星乃. .  ', '星乃'], ['...','_'],
  ['con.txt', '_con.txt'], ['LPT1', '_LPT1'], ['COM10','COM10'], ['nUL .mp4','_nUL .mp4'],
])('normalizes %s for Windows', (value, expected) => expect(sanitizeFileName(value)).toBe(expected))
