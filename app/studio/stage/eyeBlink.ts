export interface Motion3CurveLike { Id?: string; Segments?: number[] }
export interface Motion3JsonLike { Curves?: Motion3CurveLike[] }
export interface EyeBlinkProfile {
  seed: number
  applyBodyL: number[] | null
  applyBodyR: number[] | null
  periodicAnchorSec: number
}

const CLOSING = 0.1, CLOSED = 0.05, OPENING = 0.15
const TOTAL = CLOSING + CLOSED + OPENING
const MIN_GAP = 2.2, MAX_GAP = 4.6
const clamp01 = (v: number) => Math.min(1, Math.max(0, v))
const smoothstep = (u: number) => { const x = clamp01(u); return x * x * (3 - 2 * x) }

function walkSegments(
  segments: number[] | null | undefined,
  visit: (type: number, t0: number, v0: number, t1: number, v1: number, cy1: number, cy2: number) => boolean,
): number {
  if (!segments || segments.length < 2) return 1
  let t0 = segments[0], v0 = segments[1], i = 2
  while (i < segments.length) {
    const type = segments[i++]
    if (type === 1) {
      const [, cy1, , cy2, t1, v1] = segments.slice(i, i + 6)
      i += 6
      if (cy1 === undefined || cy2 === undefined || t1 === undefined || v1 === undefined) break
      if (visit(type, t0, v0, t1, v1, cy1, cy2)) return v1
      t0 = t1; v0 = v1
    } else if (type === 0 || type === 2 || type === 3) {
      const t1 = segments[i++], v1 = segments[i++]
      if (t1 === undefined || v1 === undefined) break
      if (visit(type, t0, v0, t1, v1, 0, 0)) return v1
      t0 = t1; v0 = v1
    } else break
  }
  return v0
}

export function evaluateMotion3Curve(segments: number[], timeSec: number): number {
  if (segments.length < 2) return 1
  if (timeSec <= segments[0]) return segments[1]
  let out = segments[1]
  walkSegments(segments, (type, t0, v0, t1, v1, cy1, cy2) => {
    out = v0
    if (type === 2 ? timeSec < t1 : timeSec <= t1) {
      if (type === 0) out = t1 > t0 ? v0 + ((v1 - v0) * (timeSec - t0)) / (t1 - t0) : v1
      else if (type === 1) {
        const u = t1 > t0 ? (timeSec - t0) / (t1 - t0) : 1, om = 1 - u
        out = om ** 3 * v0 + 3 * om ** 2 * u * cy1 + 3 * om * u ** 2 * cy2 + u ** 3 * v1
      } else out = type === 2 ? v0 : v1
      return true
    }
    out = v1
    return false
  })
  return out
}

function findLastDipEndSec(segments: number[] | null): number {
  let lastEnd = 0
  walkSegments(segments, (type, _t0, v0, t1, v1, cy1, cy2) => {
    if (v0 < 0.95 || v1 < 0.95 || (type === 1 && (cy1 < 0.95 || cy2 < 0.95))) lastEnd = Math.max(lastEnd, t1)
    return false
  })
  return lastEnd
}

function findEyeSegments(motion: Motion3JsonLike | null | undefined, id: string): number[] | null {
  const s = motion?.Curves?.find(c => c.Id === id)?.Segments
  return Array.isArray(s) && s.length >= 2 ? s : null
}

export function buildEyeBlinkProfile(seed: number, body: Motion3JsonLike | null, face: Motion3JsonLike | null): EyeBlinkProfile {
  const bL = findEyeSegments(body, 'ParamEyeLOpen'), bR = findEyeSegments(body, 'ParamEyeROpen')
  return {
    seed,
    applyBodyL: findEyeSegments(face, 'ParamEyeLOpen') ? bL : null,
    applyBodyR: findEyeSegments(face, 'ParamEyeROpen') ? bR : null,
    periodicAnchorSec: Math.max(findLastDipEndSec(bL), findLastDipEndSec(bR)),
  }
}

export function samplePeriodicBlink(timeSec: number, seed: number, anchorSec: number): number {
  if (timeSec <= anchorSec) return 1
  let state = (Math.imul(seed | 0, 2654435761) ^ 0x9e3779b9) >>> 0
  let cursor = anchorSec
  for (let i = 0; i < 5000; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const start = cursor + MIN_GAP + (state / 4294967296) * (MAX_GAP - MIN_GAP)
    if (timeSec < start) return 1
    const local = timeSec - start
    if (local < CLOSING) return 1 - smoothstep(local / CLOSING)
    if (local < CLOSING + CLOSED) return 0
    if (local < TOTAL) return smoothstep((local - CLOSING - CLOSED) / OPENING)
    cursor = start + TOTAL
  }
  return 1
}

export function sampleEyeBlinkMultiplier(p: EyeBlinkProfile, timeSec: number): [number, number] {
  const t = Math.max(0, timeSec), per = samplePeriodicBlink(t, p.seed, p.periodicAnchorSec)
  return [
    (p.applyBodyL ? clamp01(evaluateMotion3Curve(p.applyBodyL, t)) : 1) * per,
    (p.applyBodyR ? clamp01(evaluateMotion3Curve(p.applyBodyR, t)) : 1) * per,
  ]
}
