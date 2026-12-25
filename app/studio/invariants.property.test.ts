import { afterEach, describe, expect, it, vi } from 'vitest'
import { sharedFrames } from './stage/rawFrames'
import { encodeCanvas } from './stage/canvasEncoder'
import { buildCatalogSearchIndex, countGroupEntryMatches, highlightSegments, normalizeSearchText, tokenizeQuery } from './lib/search'
import { matchesTake } from './lib/nav'
import { evaluateMotion3Curve, sampleEyeBlinkMultiplier, buildEyeBlinkProfile } from './stage/eyeBlink'
import { sanitizeFileName } from './lib/inputs'
import type { CatalogData, VoiceEntry, VoiceGroup } from './lib/types'

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('INV-3: sharedFrames & canvasEncoder resource lifecycle invariants', () => {
  it('releases WebView2 shared ArrayBuffer when sharedbufferreceived fires before request() rejects', async () => {
    const released: ArrayBuffer[] = []
    const listeners = new Map<string, Set<EventListener>>()
    const webview = {
      addEventListener(type: string, fn: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn)
      },
      releaseBuffer(buf: ArrayBuffer) {
        released.push(buf)
      },
    }
    vi.stubGlobal('window', {
      chrome: { webview },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    })

    const buf = new ArrayBuffer(2 * 64)
    const result = await sharedFrames('job-leak-test', 64, async () => {
      // Simulate Rust posting the shared buffer before request() times out / rejects
      for (const fn of listeners.get('sharedbufferreceived') ?? []) {
        fn({ additionalData: 'job-leak-test', getBuffer: () => buf } as unknown as Event)
      }
      throw new Error('rx timeout after post')
    })

    expect(result).toBeUndefined()
    expect(released).toEqual([buf])
  })

  it('aborts promptly and closes VideoEncoder when encoder.flush() hangs after cancellation', async () => {
    let cancelled = false
    const close = vi.fn()
    vi.stubGlobal('VideoFrame', class {
      close() {}
    })
    vi.stubGlobal('VideoEncoder', class extends EventTarget {
      encodeQueueSize = 0
      state = 'configured'
      constructor(private sink: VideoEncoderInit) { super() }
      configure() {}
      close() {
        this.state = 'closed'
        close()
      }
      encode(_frame: unknown) {
        this.sink.output({ timestamp: 0, byteLength: 4, copyTo() {} } as unknown as EncodedVideoChunk)
      }
      flush() {
        // Trigger cancel during a stalled GPU driver flush that never resolves
        setTimeout(() => { cancelled = true }, 20)
        return new Promise<void>(() => {})
      }
    })

    const started = performance.now()
    await Promise.race([
      encodeCanvas(
        {} as HTMLCanvasElement,
        { codec: 'avc1.64002a', width: 64, height: 64, framerate: 60 },
        1,
        vi.fn(),
        () => cancelled,
        async () => {},
        vi.fn(),
      ),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('encodeCanvas hung in flush()')), 1000)),
    ])
    expect(performance.now() - started).toBeLessThan(1000)
    expect(close).toHaveBeenCalledOnce()
  })
})

describe('INV-4 & Search/EyeBlink/Inputs generative property tests', () => {
  it('highlightSegments preserves exact source text across 150 random UTF-16/emoji/CJK strings', () => {
    const rng = mulberry32(0x5e4a101)
    const alphabet = [
      'A', 'z', '０', '９', 'Ａ', 'ｂ', '　', ' ', 'ア', 'ン', 'あ', 'ん',
      '东', '東', '绘', '絵', '梦', '夢', '🌟', '🎵', '💖', '🎤', '!', '?', '\n',
    ]
    for (let trial = 0; trial < 150; trial++) {
      const len = Math.floor(rng() * 35)
      let text = ''
      for (let i = 0; i < len; i++) text += alphabet[Math.floor(rng() * alphabet.length)]
      const rawQuery = alphabet[Math.floor(rng() * alphabet.length)] + alphabet[Math.floor(rng() * alphabet.length)]
      const tokens = tokenizeQuery(rawQuery)
      const segs = highlightSegments(text, tokens)
      expect(segs.map(s => s.text).join('')).toBe(text)
      // Verify idempotency of fast charCodeAt normalizeSearchText
      expect(normalizeSearchText(normalizeSearchText(text))).toBe(normalizeSearchText(text))
    }
  })

  it('countGroupEntryMatches equals matchesTake count across random catalog groups & filters', () => {
    const rng = mulberry32(0x5e4a102)
    const units = ['light_sound', 'idol', 'street', 'theme_park', 'school_refusal', 'piapro']
    const entries: VoiceEntry[] = Array.from({ length: 40 }, (_, i) => ({
      id: i + 1,
      characterId: (i % 26) + 1,
      characterName: i % 2 === 0 ? '東雲 絵名' : '初音 ミク',
      unit: units[i % units.length],
      unitLabel: '25時',
      speakerLabel: i % 2 === 0 ? '東雲 絵名 (25時)' : '初音 ミク',
      accentColor: '#33ccbb',
      serif: i % 3 === 0 ? 'お誕生日おめでとう！ＡＢＣ' : 'こんにちは、みんな！ミク',
      voice: `system_birthday_${String((i % 26) + 1).padStart(3, '0')}_add2025_001`,
      motion: 'm1',
      expression: 'e1',
      assetbundleName: 'ab',
      publishedAt: 1700000000000,
      closedAt: 1700086400000,
      specialSeasonId: 0,
      modelBundleName: 'm',
      motionBundleName: 'mb',
      motionBundleFallbacks: [],
      voiceBundleName: 'vb',
    }))
    const group: VoiceGroup = {
      key: 'birthday_2025_019',
      title: '絵名 2025 誕生日',
      year: 2025,
      targetCharacterId: 19,
      accentColor: '#ccaa88',
      isBirthday: true,
      publishedAt: 1700000000000,
      closedAt: 1700086400000,
      entries,
    }
    const catalog: CatalogData = {
      birthdayGroups: [group],
      otherGroups: [],
      costumesByChar: {},
      status: { ready: true } as CatalogData['status'],
    }
    const idx = buildCatalogSearchIndex(catalog)
    const queries = ['绘名', 'miku', '誕生日', 'abc 絵名', '25ji', '不存在的词']
    for (const q of queries) {
      const tokens = tokenizeQuery(q)
      for (let t = 0; t < 15; t++) {
        const filters = {
          characterId: rng() < 0.5 ? null : Math.floor(rng() * 26) + 1,
          unit: rng() < 0.5 ? null : units[Math.floor(rng() * units.length)],
        }
        const expected = group.entries.filter(e => matchesTake(idx, group, e, tokens, filters)).length
        expect(countGroupEntryMatches(idx, group, tokens, filters)).toBe(expected)
      }
    }
  })

  it('evaluateMotion3Curve & sampleEyeBlinkMultiplier stay finite, bounded in [0,1], and match bezier math across 200 random curves', () => {
    const rng = mulberry32(0x5e4a103)
    const refEval = (segments: number[], timeSec: number): number => {
      if (segments.length < 2) return 1
      if (timeSec <= segments[0]) return segments[1]
      let t0 = segments[0], v0 = segments[1], i = 2, out = v0
      while (i < segments.length) {
        const type = segments[i++]
        if (type === 1) {
          const [, cy1, , cy2, t1, v1] = segments.slice(i, i + 6)
          i += 6
          if (cy1 === undefined || cy2 === undefined || t1 === undefined || v1 === undefined) break
          out = v0
          if (timeSec <= t1) {
            const u = t1 > t0 ? (timeSec - t0) / (t1 - t0) : 1, om = 1 - u
            return om ** 3 * v0 + 3 * om ** 2 * u * cy1 + 3 * om * u ** 2 * cy2 + u ** 3 * v1
          }
          out = v1; t0 = t1; v0 = v1
        } else if (type === 0 || type === 2 || type === 3) {
          const t1 = segments[i++], v1 = segments[i++]
          if (t1 === undefined || v1 === undefined) break
          out = v0
          if (type === 2 ? timeSec < t1 : timeSec <= t1) {
            if (type === 0) return t1 > t0 ? v0 + ((v1 - v0) * (timeSec - t0)) / (t1 - t0) : v1
            return type === 2 ? v0 : v1
          }
          out = v1; t0 = t1; v0 = v1
        } else break
      }
      return out
    }

    for (let trial = 0; trial < 200; trial++) {
      const segs = [0, rng()]
      let t = 0
      const count = 1 + Math.floor(rng() * 12)
      for (let s = 0; s < count; s++) {
        const kind = Math.floor(rng() * 4)
        const dt = 0.05 + rng() * 0.5
        const t1 = t + dt
        if (kind === 1) {
          segs.push(1, t + dt * 0.3, rng(), t + dt * 0.7, rng(), t1, rng())
        } else {
          segs.push(kind, t1, rng())
        }
        t = t1
      }
      // Inject occasional truncated tail on last 20 trials
      if (trial >= 180) segs.push(1, t + 0.1, 0.5)
      const profile = buildEyeBlinkProfile(trial + 1, { Curves: [{ Id: 'ParamEyeLOpen', Segments: segs }] }, { Curves: [{ Id: 'ParamEyeLOpen', Segments: [0, 1] }] })
      for (let k = 0; k < 5; k++) {
        const ts = rng() * (t + 5)
        expect(evaluateMotion3Curve(segs, ts)).toBe(refEval(segs, ts))
        const [l, r] = sampleEyeBlinkMultiplier(profile, ts)
        expect(l).toBeGreaterThanOrEqual(0)
        expect(l).toBeLessThanOrEqual(1)
        expect(r).toBeGreaterThanOrEqual(0)
        expect(r).toBeLessThanOrEqual(1)
      }
    }
    // Pre-start boundary clamp: timeSec < segments[0] must return segments[1] without linear extrapolation
    const delayed = [1.0, 0.4, 0, 2.0, 1.0]
    expect(evaluateMotion3Curve(delayed, 0.2)).toBe(0.4)
    expect(evaluateMotion3Curve(delayed, 1.0)).toBe(0.4)
    // Full-width ASCII folding & query token deduplication
    expect(normalizeSearchText('ＡＢＣ１２３！　ｘｙｚ')).toBe('abc123! xyz')
    expect(tokenizeQuery('miku  MIKU  ミク  みく')).toEqual(['miku', 'みく'])
  })

  it('sanitizeFileName neutralizes all Windows reserved names, superscripts, control chars, and trailing dots', () => {
    const cases = [
      'CON', 'con.txt', 'PRN', 'AUX', 'NUL', 'COM1', 'COM9', 'LPT1', 'LPT9',
      'COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³',
      'evil:ads', 'a/b\\c*d?e"f<g>h|i', '...', '   ', '\u0000\u001f',
    ]
    for (const raw of cases) {
      const clean = sanitizeFileName(raw)
      expect(clean.length).toBeGreaterThan(0)
      expect(clean).not.toMatch(/[<>:"/\\|?*\u0000-\u001f]/)
      expect(clean).not.toMatch(/[. ]$/)
      const stem = clean.split('.')[0].toLowerCase()
      expect(stem).not.toMatch(/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/)
    }
  })
})
