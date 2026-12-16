import { describe, expect, it } from 'vitest';
import { FONT_MAX_PX, FONT_MIN_PX, fitBubbleText, wrapTextLines } from './bubbleRenderer';

describe('bubbleRenderer layout', () => {
  const fixedMeasure = (fontSize: number, str: string) => {
    let w = 0;
    for (const ch of str) {
      w += ch === ' ' ? fontSize * 0.35 : fontSize;
    }
    return w;
  };

  it('respects explicit newlines and wraps long Japanese text cleanly', () => {
    const lines = wrapTextLines('あいうえお\nかきくけこさしすせそ', 160, (s) => fixedMeasure(32, s));
    expect(lines).toEqual(['あいうえお', 'かきくけこ', 'さしすせそ']);
  });

  it('keeps base font size 32px for normal short lines', () => {
    const res = fitBubbleText('一歌ちゃん、お誕生日おめでとう！', 484, 128, fixedMeasure);
    expect(res.fontSize).toBe(FONT_MAX_PX);
    expect(res.lines.length).toBeLessThanOrEqual(3);
  });

  it('bounds measurement passes even for overflowing paragraphs', () => {
    const sizes = new Set<number>();
    const result = fitBubbleText('あ'.repeat(150), 484, 128, (size, s) => {
      sizes.add(size);
      return fixedMeasure(size, s);
    });
    expect(result.fontSize).toBe(FONT_MIN_PX);
    expect(sizes.size).toBeLessThanOrEqual(5);
  });

  it('shrinks font size down when text is very long, clamped at 18px', () => {
    const veryLong = 'あ'.repeat(160);
    const res = fitBubbleText(veryLong, 484, 128, fixedMeasure);
    expect(res.fontSize).toBe(FONT_MIN_PX);
    expect(res.lines.length).toBeGreaterThan(3);
  });
});
