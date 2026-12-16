export interface Motion3CurveLike {
  Id?: string;
  Segments?: number[];
}

export interface Motion3JsonLike {
  Curves?: Motion3CurveLike[];
}

export interface EyeBlinkProfile {
  seed: number;
  applyBodyL: number[] | null;
  applyBodyR: number[] | null;
  periodicAnchorSec: number;
}

const BLINK_CLOSING_SEC = 0.1;
const BLINK_CLOSED_SEC = 0.05;
const BLINK_OPENING_SEC = 0.15;
const BLINK_TOTAL_SEC = BLINK_CLOSING_SEC + BLINK_CLOSED_SEC + BLINK_OPENING_SEC;
const BLINK_MIN_GAP_SEC = 2.2;
const BLINK_MAX_GAP_SEC = 4.6;

function smoothstep(u: number): number {
  const x = Math.min(1, Math.max(0, u));
  return x * x * (3 - 2 * x);
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

export function evaluateMotion3Curve(segments: number[], timeSec: number): number {
  if (segments.length < 2) return 1;
  let t0 = segments[0];
  let v0 = segments[1];
  if (timeSec <= t0) return v0;
  let i = 2;
  while (i < segments.length) {
    const type = segments[i++];
    if (type === 0) {
      const t1 = segments[i++];
      const v1 = segments[i++];
      if (t1 === undefined || v1 === undefined) break;
      if (timeSec <= t1) {
        return t1 > t0 ? v0 + ((v1 - v0) * (timeSec - t0)) / (t1 - t0) : v1;
      }
      t0 = t1;
      v0 = v1;
    } else if (type === 1) {
      const cx1 = segments[i++];
      const cy1 = segments[i++];
      const cx2 = segments[i++];
      const cy2 = segments[i++];
      const t1 = segments[i++];
      const v1 = segments[i++];
      if (cx1 === undefined || cy1 === undefined || cx2 === undefined || cy2 === undefined || t1 === undefined || v1 === undefined) {
        break;
      }
      if (timeSec <= t1) {
        const u = t1 > t0 ? (timeSec - t0) / (t1 - t0) : 1;
        const om = 1 - u;
        return om * om * om * v0 + 3 * om * om * u * cy1 + 3 * om * u * u * cy2 + u * u * u * v1;
      }
      t0 = t1;
      v0 = v1;
    } else if (type === 2) {
      const t1 = segments[i++];
      const v1 = segments[i++];
      if (t1 === undefined || v1 === undefined) break;
      if (timeSec < t1) return v0;
      t0 = t1;
      v0 = v1;
    } else if (type === 3) {
      const t1 = segments[i++];
      const v1 = segments[i++];
      if (t1 === undefined || v1 === undefined) break;
      if (timeSec <= t1) return v1;
      t0 = t1;
      v0 = v1;
    } else {
      break;
    }
  }
  return v0;
}

function findLastDipEndSec(segments: number[] | null): number {
  if (!segments || segments.length < 2) return 0;
  let lastEnd = 0;
  let v0 = segments[1];
  let i = 2;
  while (i < segments.length) {
    const type = segments[i++];
    if (type === 0 || type === 2 || type === 3) {
      const t1 = segments[i++];
      const v1 = segments[i++];
      if (t1 === undefined || v1 === undefined) break;
      if (v0 < 0.95 || v1 < 0.95) lastEnd = Math.max(lastEnd, t1);
      v0 = v1;
    } else if (type === 1) {
      i += 1; // skip cx1
      const cy1 = segments[i++];
      i += 1; // skip cx2
      const cy2 = segments[i++];
      const t1 = segments[i++];
      const v1 = segments[i++];
      if (cy1 === undefined || cy2 === undefined || t1 === undefined || v1 === undefined) break;
      if (v0 < 0.95 || v1 < 0.95 || cy1 < 0.95 || cy2 < 0.95) lastEnd = Math.max(lastEnd, t1);
      v0 = v1;
    } else {
      break;
    }
  }
  return lastEnd;
}

function findEyeSegments(motion: Motion3JsonLike | null | undefined, id: string): number[] | null {
  const curve = motion?.Curves?.find((c) => c.Id === id);
  return curve && Array.isArray(curve.Segments) && curve.Segments.length >= 2 ? curve.Segments : null;
}

export function buildEyeBlinkProfile(
  seed: number,
  bodyMotion: Motion3JsonLike | null,
  faceMotion: Motion3JsonLike | null,
): EyeBlinkProfile {
  const bodySegL = findEyeSegments(bodyMotion, 'ParamEyeLOpen');
  const bodySegR = findEyeSegments(bodyMotion, 'ParamEyeROpen');
  const faceHasL = findEyeSegments(faceMotion, 'ParamEyeLOpen') !== null;
  const faceHasR = findEyeSegments(faceMotion, 'ParamEyeROpen') !== null;
  return {
    seed,
    applyBodyL: faceHasL ? bodySegL : null,
    applyBodyR: faceHasR ? bodySegR : null,
    periodicAnchorSec: Math.max(findLastDipEndSec(bodySegL), findLastDipEndSec(bodySegR)),
  };
}

export function samplePeriodicBlink(timeSec: number, seed: number, anchorSec: number): number {
  if (timeSec <= anchorSec) return 1;
  let state = (Math.imul(seed | 0, 2654435761) ^ 0x9e3779b9) >>> 0;
  const nextRand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  let cursor = anchorSec;
  for (let i = 0; i < 5000; i++) {
    const blinkStart = cursor + BLINK_MIN_GAP_SEC + nextRand() * (BLINK_MAX_GAP_SEC - BLINK_MIN_GAP_SEC);
    if (timeSec < blinkStart) return 1;
    const local = timeSec - blinkStart;
    if (local < BLINK_CLOSING_SEC) return 1 - smoothstep(local / BLINK_CLOSING_SEC);
    if (local < BLINK_CLOSING_SEC + BLINK_CLOSED_SEC) return 0;
    if (local < BLINK_TOTAL_SEC) {
      return smoothstep((local - BLINK_CLOSING_SEC - BLINK_CLOSED_SEC) / BLINK_OPENING_SEC);
    }
    cursor = blinkStart + BLINK_TOTAL_SEC;
  }
  return 1;
}

export function sampleEyeBlinkMultiplier(profile: EyeBlinkProfile, timeSec: number): [number, number] {
  const t = Math.max(0, timeSec);
  const periodic = samplePeriodicBlink(t, profile.seed, profile.periodicAnchorSec);
  const bodyL = profile.applyBodyL ? clamp01(evaluateMotion3Curve(profile.applyBodyL, t)) : 1;
  const bodyR = profile.applyBodyR ? clamp01(evaluateMotion3Curve(profile.applyBodyR, t)) : 1;
  return [bodyL * periodic, bodyR * periodic];
}
