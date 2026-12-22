import { nextTick } from 'vue'
import type { CatalogData, VoiceGroup } from './lib/types'
import type { StageVisualState } from './stage/VoiceStageEngine'
import type { usePlayer } from './player'
import { invoke, render, join, ext, type Info, call, prepare } from './native'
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
async function checkControls(id: number) {
  const tail = document.querySelector<HTMLInputElement>('.controls input[type=number]')!
  const saved = tail.value
  const change = (value: string) => {
    tail.value = value
    tail.dispatchEvent(new Event('change'))
    return tail.value
  }
  if (change('60') !== '60' || change('99') !== '60' || change('') !== '60' ||
      change('0') !== '0' || change('-1') !== '0') throw Error('Tail input out of sync')
  change(saved)
  const search = document.querySelector<HTMLInputElement>('.library .search input')!
  search.value = String(id)
  search.dispatchEvent(new Event('input'))
  const deadline = performance.now() + 2000
  while (!document.querySelector('.take.selected.match') && performance.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 20))
  if (!document.querySelector('.take.selected.match')) throw Error('Search match not highlighted')
  search.value = ''
  search.dispatchEvent(new Event('input'))
}

async function checkSettings() {
  const button = (selector: string) => {
    const found = document.querySelector<HTMLButtonElement>(selector)
    if (!found) throw Error('Missing button ' + selector)
    return found
  }
  button('button[aria-label="数据来源"]').click()
  const dlgDeadline = performance.now() + 2000
  while (!document.querySelectorAll('input[name="masterMode"]').length && performance.now() < dlgDeadline)
    await new Promise(resolve => setTimeout(resolve, 20))
  const modes = document.querySelectorAll<HTMLInputElement>('input[name="masterMode"]')
  if (modes.length !== 2 || !modes[0].checked) throw Error('Automatic source mode missing')
  modes[1].click()
  await nextTick()
  const sources = document.querySelectorAll<HTMLInputElement>('.source-option input')
  if (sources.length !== 4 || !document.querySelector('.source-option input:checked'))
    throw Error('Master sources missing')
  const mirror = document.querySelector<HTMLInputElement>('.asset-options input[value="moesekai"]')!
  mirror.click()
  await nextTick()
  if (!mirror.checked || !document.querySelector('.source-option input:checked')) throw Error('Source settings are not independent')
  const other = sources[0].checked ? sources[1] : sources[0]
  other.click()
  await nextTick()
  if (!other.checked || !document.querySelector('.source-list code')?.textContent?.startsWith('https://'))
    throw Error('Cannot select master source')
  button('.settings-nav button:last-child').click()
  await nextTick()
  button('.identity button:last-child').click()
  const licDeadline = performance.now() + 2000
  while (!document.querySelector('.licenses pre')?.textContent?.includes('MIT License') && performance.now() < licDeadline)
    await new Promise(resolve => setTimeout(resolve, 20))
  if (!document.querySelector('.licenses pre')?.textContent?.includes('MIT License'))
    throw Error('Missing application license')
  button('.settings-nav button:nth-child(2)').click()
  await nextTick()
  if (document.querySelector<HTMLInputElement>('.source-option input:checked')?.value !== other.value)
    throw Error('Switching tabs discarded source preference')
  button('.dialog button[title="关闭"]').click()
  await nextTick()
  button('button[title="设置与更新"]').click()
  await nextTick()
  if (!document.querySelector('.dialog .updates')) throw Error('Settings did not open')
  document.querySelector<HTMLButtonElement>('.dialog button[title="关闭"]')!.click()
  await nextTick()
  if (document.querySelector('.dialog')) throw Error('Settings did not close')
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
    bundles: cat.status.bundleCount,
    softwareRendering: info.softwareRendering,
  }
  if (!document.querySelector('.studio .stage')) throw Error('Vue did not mount')
  if (info.smokeBrowse) {
    let consoleErrors = 0
    const origError = console.error
    console.error = (...args: unknown[]) => { consoleErrors++; origError(...args) }
    const onErr = () => { consoleErrors++ }
    window.addEventListener('error', onErr)
    window.addEventListener('unhandledrejection', onErr)
    try {
      if (!cat.status.ready) throw Error('No cached library for browse benchmark')
      const all = [...cat.birthdayGroups, ...cat.otherGroups]
      const cachedEntries: { group: VoiceGroup; id: number; characterId: number; model: string }[] = []
      const modelsByChar = new Map<number, Set<string>>()
      for (const g of all) {
        const ids = new Set(await call<number[]>('cache', { groupKey: g.key }).catch(() => []))
        for (const e of g.entries) {
          if (!ids.has(e.id)) continue
          let set = modelsByChar.get(e.characterId)
          if (!set) modelsByChar.set(e.characterId, (set = new Set()))
          set.add(e.modelBundleName)
          cachedEntries.push({ group: g, id: e.id, characterId: e.characterId, model: e.modelBundleName })
        }
      }
      const picks: typeof cachedEntries = []
      const multi = cachedEntries.find(e => (modelsByChar.get(e.characterId)?.size ?? 0) >= 2)
      if (multi) picks.push(multi)
      for (const e of cachedEntries) {
        if (picks.length >= 5) break
        if (!picks.some(p => p.characterId === e.characterId)) picks.push(e)
      }
      if (!picks.length) throw Error('No cached entries found')
      player.audio.muted = true
      for (const pick of picks) await choose(pick.group, false, pick.id)
      const swapPick = picks.find(p => (modelsByChar.get(p.characterId)?.size ?? 0) >= 2) ?? picks[0]
      await choose(swapPick.group, false, swapPick.id)
      const swapEntry = player.item.value?.entry
      let costumeSwitches = 0
      if (swapEntry) {
        const alternates = [...(modelsByChar.get(swapEntry.characterId) ?? [])].filter(m => m !== swapEntry.modelBundleName)
        for (const bundle of alternates.slice(0, 2)) {
          await player.load(swapEntry, bundle, false)
          costumeSwitches++
        }
        if (alternates.length) {
          await player.load(swapEntry, '', false)
          costumeSwitches++
        }
      }
      await player.toggle()
      const dl = performance.now() + 2000
      while (player.audio.currentTime < 0.8 && !player.audio.ended && performance.now() < dl)
        await new Promise(r => setTimeout(r, 50))
      const engine = player.engine.value
      if (engine) {
        await engine.seekTo(0.05)
        await engine.seekTo(0.5)
        await engine.seekTo(0.2)
      }
      player.stop()
      await new Promise(r => setTimeout(r, 1000))
      return invoke('smoke_result', {
        report: { ...report, browseCount: picks.length, costumeSwitches, played: player.audio.currentTime, consoleErrors },
      })
    } finally {
      console.error = origError
      window.removeEventListener('error', onErr)
      window.removeEventListener('unhandledrejection', onErr)
    }
  }
  if ((info.smokeImport || info.smokeGroup || info.smokeColor || info.smokeBench || info.smokeStress) && !cat.status.ready)
    throw Error('No test library available')
  if (!info.smokeBench) await checkSettings()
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
  if (!info.smokeBench) await checkControls(id)
  await player.toggle()
  const playbackDeadline = performance.now() + 5000
  while (player.audio.currentTime < 0.35 && !player.audio.ended && performance.now() < playbackDeadline)
    await new Promise((resolve) => setTimeout(resolve, 50))
  player.stop()
  const played = player.audio.currentTime
  if (!played) throw Error(`Audio stalled (state ${player.audio.readyState}, paused ${player.audio.paused})`)
  await engine.seekTo(0.01)
  await engine.seekTo(0.75)
  await engine.seekTo(0.1)
  const results = []
  if (info.smokeStress) {
    const ids = await call<number[]>('cache', { groupKey: group.key })
    if (!group.entries.every(e => ids.includes(e.id))) throw Error('Incomplete stress fixture')
    const start = performance.now()
    let bytes = 0
    const samples = []
    engine.beginBatch()
    for (let i = 0; i < info.stressCount; i++) {
      const begin = performance.now()
      const entry = await prepare(group.entries[i % group.entries.length].id)
      const prepared = performance.now()
      await engine.loadEntry(entry)
      const loaded = performance.now()
      const result = await render(
        engine, entry, { ...visual(), viewport: { width: 320, height: 180 }, showBubble: false },
        { format: 'mov_alpha', fps: 30, tail: 0.5 - entry.lipSync.durationSec, hardware: false },
        join(info.defaultOutputDir, `stress-${i}.mov`), () => false, () => {},
      )
      if (result.frames !== 15 || !result.bytes) throw Error(`Incomplete clip ${i}`)
      const end = performance.now()
      samples.push({ id: entry.entry.id, prepare: prepared - begin, audio: entry.audioMs,
        load: loaded - prepared, setup: end - loaded - result.timing.pipeline,
        ...result.timing, total: end - begin })
      bytes += result.bytes
      if ((i + 1) % 100 === 0 || i + 1 === info.stressCount) results.push({ count: i + 1, ms: performance.now() - start, bytes })
    }
    const stats = engine.batchStats()
    engine.endBatch()
    return invoke('smoke_result', { report: { ...report, id, results, samples, stats } })
  }
  if (info.smokeBench) {
    const start = performance.now()
    for (let i = 0; i < 60; i++) await engine.seekTo(((i * 17) % 60) / 10)
    const seekMs = (performance.now() - start) / 60
    const original = engine.exportFrames.bind(engine)
    const referenceBytes = new Uint8Array(640 * 360 * 4 * 30)
    for (const [name, width, height] of [
      ['first', 640, 360], ['repeat', 640, 360], ['uhd', 3840, 2160], ['binary', 640, 360],
    ] as const) {
      let sendMs = 0, bytes = 0, differences = 0, maxDelta = 0
      engine.exportFrames = (opts) => original({
        ...opts,
        async onBatch(data, n) {
          if (name === 'first') referenceBytes.set(data, bytes)
          else if (name !== 'uhd') {
            for (let i = 0; i < data.length; i++) {
              const delta = Math.abs(data[i] - referenceBytes[bytes + i])
              if (!delta) continue
              differences++
              maxDelta = Math.max(maxDelta, delta)
            }
          }
          const t = performance.now()
          await opts.onBatch(data, n)
          sendMs += performance.now() - t
          bytes += data.byteLength
        },
      })
      const t = performance.now()
      const result = await render(
        engine, p, { ...visual(), viewport: { width, height }, showBubble: false },
        { format: 'mov_alpha', fps: 60, tail: 0.5 - p.lipSync.durationSec, hardware: false, binaryOnly: name === 'binary' },
        join(info.defaultOutputDir, name + '.mov'), () => false, () => {},
      )
      results.push({ name, ms: performance.now() - t, sendMs, bytes, frames: result.frames, shared: result.shared, differences, maxDelta })
      if (info.softwareRendering && differences) throw Error(`${name}: ${differences} RGBA bytes changed`)
    }
    engine.exportFrames = original
    const mp4 = []
    for (const width of [1920, 3840]) {
      const start = performance.now()
      const result = await render(
        engine, p, { ...visual(), viewport: { width, height: width * 9 / 16 }, showBubble: false },
        { format: 'mp4', fps: 60, tail: 1 - p.lipSync.durationSec, hardware: true },
        join(info.defaultOutputDir, width + '.mp4'), () => false, () => {},
      )
      mp4.push({ width, ms: performance.now() - start, ...result })
    }
    return invoke('smoke_result', { report: { ...report, id, seekMs, results, mp4 } })
  }
  if (info.smokeColor) {
    const state = {
      ...visual(),
      viewport: { width: 1024, height: 1600 },
      zoom: 1.09,
      offsetY: 12,
      showBubble: true,
      bubbleText: p.entry.serif,
    }
    // Sample each run's first draw synchronously, just before encoding it.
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
    let png = ''
    if (format === 'webm_alpha') {
      const step = engine.stepAt
      engine.stepAt = (...args) => {
        engine.stepAt = step
        step.apply(engine, args)
        png = player.host.value!.querySelector('canvas')!.toDataURL('image/png').split(',')[1]
      }
    }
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
    if (format === 'webm_alpha') {
      if (!png) throw Error('Missing transparent reference')
      await call('save_png', { entryId: id, outputDir: info.defaultOutputDir, png })
      await call('save_wav', { entryId: id, outputDir: info.defaultOutputDir })
    }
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
