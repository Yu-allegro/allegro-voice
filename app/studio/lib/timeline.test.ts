import { expect, it } from 'vitest';
import { previewTime } from './timeline';

const audio = { currentTime: 2.6, paused: false, ended: false, seeking: false };

it('uses the actual voice clock after seeking', () => {
  expect(previewTime(2.5, 0.02, 12, 7, audio)).toBe(2.6);
  expect(previewTime(1, 0.02, 12, 7, { ...audio, seeking: true })).toBe(1);
  expect(previewTime(3, 0.02, 12, 7, audio)).toBe(3);
});

it('advances through silent tail and stops at the end', () => {
  expect(previewTime(8, 0.25, 12, 7, audio)).toBe(8.25);
  expect(previewTime(6.99, 0.02, 12, 7, { ...audio, ended: true })).toBeCloseTo(7.01);
  expect(previewTime(11.99, 0.02, 12, 7, null)).toBe(12);
});
