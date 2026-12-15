import type { CatalogData, VoiceGroup } from '../src/lib/types'
import type { StageVisualState } from '../src/stage/VoiceStageEngine'
import type { usePlayer } from './player'
import { invoke, render, join, ext, type Info, call } from './native'
// Store only block averages so the external decoder can compare the first frame
// with the WebGL preview without shipping screenshots or any test fixtures.
function reference(canvas: HTMLCanvasElement) {
  const copy = document.createElement('canvas')
  copy.width = canvas.width
  copy.height = canvas.height
  const ctx = copy.getContext('2d')!
  ctx.drawImage(canvas, 0, 0)
  const { data } = ctx.getImageData(0, 0, copy.width, copy.height)
  const rgb = new Array<number>((copy.width / 32) * (copy.height / 32) * 3).fill(0)
  for (let y = 0; y < copy.height; y++) {
    for (let x = 0; x < copy.width; x++) {
      const tile = ((y >> 5) * (copy.width / 32) + (x >> 5)) * 3
      for (let c = 0; c < 3; c++) rgb[tile + c] += data[(y * copy.width + x) * 4 + c] / 1024
    }
  }
  return rgb.map(Math.round)
}
export async function test(
  info: Info,
  cat: CatalogData,
  player: ReturnType<typeof usePlayer>,
  choose: (g: VoiceGroup, auto: boolean, id: number) => Promise<void>,
  visual: () => StageVisualState,
  exportGroup: () => Promise<number>,
) {
  const report = {
    ok: true,
    readyMs: Math.round(performance.now()),
    groups: cat.birthdayGroups.length + cat.otherGroups.length,
  }
  if (!document.querySelector('.studio .stage')) throw Error('Vue did not mount')
  if ((info.smokeImport || info.smokeGroup || info.smokeColor) && !cat.status.ready)
    throw Error('No test library available')
  if (!cat.status.ready) return invoke('smoke_result', { report })
  const all = [...cat.birthdayGroups, ...cat.otherGroups]
  let id = info.smokeColor ? 7450 : 7441
  let group = all.find((g) => g.entries.some((e) => e.id === id))
  if (!group || !(await call<number[]>('cache', { groupKey: group.key })).includes(id)) {
    if (info.smokeColor) throw Error('Color test requires cached voice 7450')
    id = 7348
    group = all.find((g) => g.entries.some((e) => e.id === id))
  }
  if (!group) throw Error('Smoke fixture needs entry 7441 or 7348')
  await call('text', { groupKey: group.key, outputDir: info.defaultOutputDir })
  player.audio.muted = true
  await choose(group, false, id)
  const p = player.item.value,
    engine = player.engine.value
  if (!p || !engine || !p.motionUrl || !p.expressionUrl)
    throw Error(document.querySelector('.toast')?.textContent || 'Missing stage assets')
  await player.toggle()
  await new Promise((resolve) => setTimeout(resolve, 450))
  player.stop()
  const played = player.audio.currentTime
  if (!played) throw Error('Audio stalled')
  await engine.seekTo(0.75)
  await engine.seekTo(0.1)
  const results = []
  if (info.smokeColor) {
    const state = {
      ...visual(),
      viewport: { width: 1024, height: 1600 },
      zoom: 1.09,
      offsetY: 12,
      showBubble: true,
      bubbleText: p.entry.serif,
    }
    // The model's pose may differ slightly after restarting motions. Sample
    // each run's actual first draw synchronously, just before encoding it.
    const rgb: number[][] = []
    const step = engine.stepAt
    for (const [name, hardware, fast] of [
      ['hardware', true, false],
      ['software', false, false],
      ['fast', true, true],
    ] as const) {
      engine.stepAt = (...args) => {
        step.apply(engine, args)
        engine.stepAt = step
        rgb.push(reference(player.host.value!.querySelector('canvas')!))
      }
      try {
        const out = join(info.defaultOutputDir, name + '.mp4')
        results.push(
          await render(
            engine,
            p,
            state,
            {
              format: 'mp4',
              fps: 60,
              tail: name === 'hardware' ? 0 : 0.5 - p.lipSync.durationSec,
              hardware,
              fast,
            },
            out,
            () => false,
            () => {},
          ),
        )
      } finally {
        engine.stepAt = step
      }
    }
    return invoke('smoke_result', { report: { ...report, id, played, results, rgb } })
  }
  for (const format of ['mp4', 'webm_alpha', 'mov_alpha'] as const) {
    const mp4 = format === 'mp4'
    const viewport = mp4 ? { width: 1024, height: 1600 } : { width: 640, height: 360 }
    const start = performance.now()
    const out = join(info.defaultOutputDir, 'sample.' + ext(format))
    const result = await render(
      engine,
      p,
      { ...visual(), viewport, showBubble: false },
      { format, fps: 60, tail: mp4 ? 0 : 0.5 - p.lipSync.durationSec, hardware: true, fast: true },
      out,
      () => false,
      () => {},
    )
    results.push({ ...result, ms: Math.round(performance.now() - start) })
  }
  if (info.smokeGroup) {
    const ids = await call<number[]>('cache', { groupKey: group.key })
    if (!group.entries.every((e) => ids.includes(e.id))) throw Error('Group fixture is incomplete')
    const count = await exportGroup()
    if (count !== group.entries.length) throw Error('Incomplete group export')
    results.push({ group: group.key, count })
  }
  await invoke('smoke_result', { report: { ...report, id, played, results } })
}
