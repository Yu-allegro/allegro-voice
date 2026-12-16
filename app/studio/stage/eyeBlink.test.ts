import { describe, expect, it } from 'vitest';
import {
  buildEyeBlinkProfile,
  evaluateMotion3Curve,
  sampleEyeBlinkMultiplier,
  type Motion3JsonLike,
} from './eyeBlink';

const CUTE12_EYE_SEGMENTS = [0, 1, 2, 0.45, 1, 0, 0.65, 0, 2, 0.933, 0, 0, 1.167, 1, 2, 2.333, 1];

const BODY_CUTE12: Motion3JsonLike = {
  Curves: [
    { Id: 'ParamEyeLOpen', Segments: CUTE12_EYE_SEGMENTS },
    { Id: 'ParamEyeROpen', Segments: CUTE12_EYE_SEGMENTS },
  ],
};

const FACE_SMILE_01: Motion3JsonLike = {
  Curves: [
    { Id: 'ParamEyeLOpen', Segments: [0, 1, 0, 1, 1] },
    { Id: 'ParamEyeROpen', Segments: [0, 1, 0, 1, 1] },
  ],
};

const FACE_SMILE_03_NO_EYE: Motion3JsonLike = {
  Curves: [{ Id: 'ParamEyeLSmile', Segments: [0, 0, 0, 1, 0] }],
};

describe('evaluateMotion3Curve', () => {
  it('evaluates linear and stepped segments on w-cute12-nod eye curves', () => {
    expect(evaluateMotion3Curve(CUTE12_EYE_SEGMENTS, 0.2)).toBe(1);
    expect(evaluateMotion3Curve(CUTE12_EYE_SEGMENTS, 0.55)).toBeCloseTo(0.5, 4);
    expect(evaluateMotion3Curve(CUTE12_EYE_SEGMENTS, 0.75)).toBe(0);
    expect(evaluateMotion3Curve(CUTE12_EYE_SEGMENTS, 1.05)).toBeCloseTo(0.5, 2);
    expect(evaluateMotion3Curve(CUTE12_EYE_SEGMENTS, 1.5)).toBe(1);
    expect(evaluateMotion3Curve(CUTE12_EYE_SEGMENTS, 5.0)).toBe(1);
  });

  it('evaluates cubic bezier segments accurately', () => {
    const bezier = [0, 0, 1, 0.25, 0, 0.75, 1, 1, 1];
    expect(evaluateMotion3Curve(bezier, 0)).toBe(0);
    expect(evaluateMotion3Curve(bezier, 0.5)).toBeCloseTo(0.5, 4);
    expect(evaluateMotion3Curve(bezier, 1)).toBe(1);
  });
});

describe('buildEyeBlinkProfile & sampleEyeBlinkMultiplier', () => {
  it('reproduces body blink when face overrides eye curves and adds periodic blinks later', () => {
    const profile = buildEyeBlinkProfile(7331, BODY_CUTE12, FACE_SMILE_01);
    expect(profile.periodicAnchorSec).toBeCloseTo(1.167, 3);
    expect(sampleEyeBlinkMultiplier(profile, 0.75)).toEqual([0, 0]);

    // No double-blink immediately after body blink finishes before anchor + BLINK_MIN_GAP_SEC (3.367s).
    for (let t = 1.2; t < 3.35; t += 0.05) {
      expect(sampleEyeBlinkMultiplier(profile, t)).toEqual([1, 1]);
    }

    // At least one full periodic blink occurs between 3.367s and 6.5s.
    let minVal = 1;
    for (let t = 3.36; t <= 6.5; t += 0.02) {
      const [l, r] = sampleEyeBlinkMultiplier(profile, t);
      expect(l).toBe(r);
      minVal = Math.min(minVal, l);
    }
    expect(minVal).toBeLessThan(0.05);
  });

  it('does not double-apply body blink when face omits eye curves, while still blinking periodically', () => {
    const profile = buildEyeBlinkProfile(7331, BODY_CUTE12, FACE_SMILE_03_NO_EYE);
    expect(profile.applyBodyL).toBeNull();
    expect(profile.applyBodyR).toBeNull();
    expect(profile.periodicAnchorSec).toBeCloseTo(1.167, 3);
    expect(sampleEyeBlinkMultiplier(profile, 0.75)).toEqual([1, 1]);

    let minVal = 1;
    for (let t = 3.36; t <= 6.5; t += 0.02) {
      minVal = Math.min(minVal, sampleEyeBlinkMultiplier(profile, t)[0]);
    }
    expect(minVal).toBeLessThan(0.05);
  });

  it('preserves closed eyes, half-open, wink, and timestamp determinism', () => {
    const profile = buildEyeBlinkProfile(7331, BODY_CUTE12, FACE_SMILE_01);
    const first = sampleEyeBlinkMultiplier(profile, 0.55);
    const second = sampleEyeBlinkMultiplier(profile, 4.2);
    const rechecked = sampleEyeBlinkMultiplier(profile, 0.55);
    expect(first).toEqual(rechecked);
    expect(second[0]).toBe(second[1]);

    const [mulL, mulR] = sampleEyeBlinkMultiplier(profile, 0.75);
    // Closed eyes (face_smile_02): 0 * mul === 0
    expect(0 * mulL).toBe(0);
    expect(0 * mulR).toBe(0);
    // Half-open (face_smile_05 = 0.9): preserves resting ceiling while blinking
    const [openL] = sampleEyeBlinkMultiplier(profile, 0.2);
    expect(0.9 * openL).toBeCloseTo(0.9, 5);
    expect(0.9 * mulL).toBe(0);
    // Wink (L=1, R=0): right eye stays closed
    expect(1 * openL).toBe(1);
    expect(0 * openL).toBe(0);
  });
});
