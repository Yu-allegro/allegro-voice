import { expect, it } from 'vitest';
import { frameCount, previewTime } from './timeline';

const audio = { currentTime: 2.6, paused: false, ended: false, seeking: false };

it('covers every last sample at both export rates without adding a frame on an exact boundary', () => {
  for (const fps of [30, 60]) {
    for (const rate of [22050, 44100, 48000]) {
      for (let n = 0; n < 10000; n++) {
        const samples = 50000 + n;
        const frames = frameCount(samples / rate, 0, fps);
        if ((frames - 1) * rate >= samples * fps || frames * rate < samples * fps)
          throw Error(`Incorrect end frame at ${samples}/${rate} and ${fps} fps`);
      }
      for (const tail of [0, 0.5, 5, 60]) {
        expect(frameCount(1.1, tail, fps)).toBe(11 * fps / 10 + tail * fps);
      }
    }
  }
  expect(frameCount(0.01, 0, 60)).toBe(30);
  expect(() => frameCount(NaN, 0, 60)).toThrow();
});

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
