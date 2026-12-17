import { computed, ref, shallowRef, type Ref } from 'vue'
import { call, ext, join, prepare, render, type Config, type Info, type Output } from './native'
import { differences, resumeIndex, type BatchSettings, type Checkpoint } from './lib/batch'
import { sanitizeFileName } from './lib/inputs'
import type { CatalogData, PreparedEntry, VoiceGroup } from './lib/types'
import type { StageVisualState } from './stage/VoiceStageEngine'
import type { usePlayer } from './player'

interface Context {
  info: Info
  player: ReturnType<typeof usePlayer>
  group: Ref<VoiceGroup | undefined>
  data: Ref<CatalogData | undefined>
  cfg: Ref<Config>
  cached: Ref<Set<number>>
  lock: Ref<boolean>
  right: Ref<boolean>
  busy: Ref<string>
  visual: Ref<StageVisualState>
  customHash: Ref<string | undefined>
  options: Omit<Output, 'tail'>
  tell: (message: string, failed?: boolean) => void
}

// Attach a rejection handler immediately. An abandoned prefetch must neither
// reject unobserved nor update the next selection after cancellation.
function prefetch(id: number) {
  return prepare(id).then(p => ({ p }), (error: unknown) => ({ error }))
}

export function useExportJob(ctx: Context) {
  const { info, player, group, data, cfg, cached, lock, right, busy, visual, options, tell } = ctx
  const { item, loading, tail, stop, time } = player
  const checkpoint = shallowRef(info.checkpoint)
  const progress = ref(0), cancel = ref(false), detail = ref(''), failures = ref<string[]>([])
  const report = ref('')
  const temporary = ref('')
  let temporaryDir = ''
  async function cleanTemporary() {
    if (lock.value || !temporary.value) return
    busy.value = '清理中'
    try {
      const count = await call<number>('clean_temporary', { outputDir: temporaryDir })
      temporary.value = ''
      tell('已清理 ' + count + ' 个残留文件')
    } catch (e) { tell(String(e), true) }
    finally { busy.value = '' }
  }
  const resumeAt = computed(() => resumeIndex(checkpoint.value, group.value, cfg.value.outputDir,
    options.format, data.value?.status.dataVersion || ''))
  const current = computed<BatchSettings>(() => {
    const { viewport, showBubble, bgPreset, zoom, offsetX, offsetY } = visual.value
    const bg = options.format === 'mp4' ? bgPreset : 'transparent'
    return {
      width: viewport.width, height: viewport.height, showBubble, bgPreset: bg, zoom, offsetX, offsetY,
      customHash: bg === 'custom' ? ctx.customHash.value : undefined, fps: options.fps,
      tail: tail.value, fast: !!options.fast, hardware: options.hardware,
    }
  })
  const changes = computed(() => differences(checkpoint.value?.settings, current.value))
  const needsImage = computed(() => checkpoint.value?.settings?.bgPreset === 'custom' &&
    (!ctx.customHash.value || ctx.customHash.value !== checkpoint.value.settings.customHash))
  const resumeLabel = computed(() => {
    const last = checkpoint.value
    if (!last || !resumeAt.value) return ''
    const parts = [last.settings ? '沿用上次设置' : '按当前设置']
    if (last.failed?.length) parts.push('重试 ' + last.failed.length + ' 条')
    if (last.next < last.ids.length) parts.push('从第 ' + (last.next + 1) + ' 条继续')
    return parts.join(' · ')
  })
  let controller: AbortController | undefined
  function cancelJob() {
    cancel.value = true
    controller?.abort()
  }
  async function saveProgress(next: Checkpoint | null) {
    await call('checkpoint', { checkpoint: next })
    checkpoint.value = next
  }
  async function job(kind: 'cache' | 'one' | 'all' | 'text', start = 0) {
    const g = group.value, original = item.value
    if (!g || controller || lock.value || loading.value || (kind === 'one' && !original)) return
    if (start && (start !== resumeAt.value || needsImage.value)) return
    const video = kind === 'one' || kind === 'all'
    const settings = (start && checkpoint.value?.settings) || current.value
    const { width, height, bgPreset, showBubble, zoom, offsetX, offsetY, fps, tail: delay, hardware, fast } = settings
    const scene = { ...visual.value, viewport: { width, height }, bgPreset, showBubble, zoom, offsetX, offsetY }
    const out = kind === 'one' ? cfg.value.outputDir : join(cfg.value.outputDir, g.key)
    const batch = kind === 'all' ? {
      key: g.key, directory: cfg.value.outputDir, format: options.format, settings,
      version: data.value?.status.dataVersion || '', ids: g.entries.map(e => e.id),
    } : undefined
    const queue = kind === 'one' ? [original!.entry] : g.entries
    const failed = new Set<number>(start ? checkpoint.value?.failed : [])
    const indices = queue.map((_, i) => i).filter(i => i >= start || failed.has(i))
    let done = start - failed.size, next = start, stage = player.engine.value
    const started = performance.now()
    const rows: string[] = []
    let exportError = false
    const ms = (n: number) => Math.round(n) + ' 毫秒'
    report.value = ''
    right.value = true
    cancel.value = false
    controller = new AbortController()
    progress.value = 0
    busy.value = '准备中'
    detail.value = temporary.value = ''
    failures.value = []
    if (video) stop()
    try {
      if (kind === 'text' || (batch && !start)) await call('text', { groupKey: g.key, outputDir: out })
      if (kind === 'text') {
        tell('已保存台词文本和 JSON')
        return
      }
      if (video) {
        stage = await player.ensureStage()
        if (batch) stage.beginBatch()
        const count = await call<number>('temporary', { outputDir: out })
        temporaryDir = out
        if (count) temporary.value = '输出目录中有 ' + count + ' 个上次中断遗留的未完成临时文件。'
      }
      if (kind === 'cache') {
        let cursor = 0, completed = 0
        async function worker() {
          while (!cancel.value && cursor < indices.length) {
            const e = queue[indices[cursor++]]
            busy.value = '缓存 ' + (completed + 1) + ' / ' + indices.length + ' · ' + e.characterName
            try {
              const p = await prepare(e.id)
              if (p.motionWarning) throw Error(p.motionWarning)
              cached.value.add(e.id)
              done++
            } catch (err) {
              cached.value.delete(e.id)
              failures.value.push(e.id + ' · ' + e.characterName + ' · ' + err)
            }
            progress.value = ++completed / indices.length
            detail.value = '完成 ' + done + ' · 跳过 ' + failures.value.length
          }
        }
        await Promise.all(Array.from({ length: Math.min(3, indices.length) }, worker))
        const status = cancel.value ? '已停止' : '缓存完成'
        tell(status + ' · ' + done + '/' + queue.length + (failures.value.length ? ' · 跳过 ' + failures.value.length + ' 条' : ''), !!failures.value.length)
        return done
      }
      if (batch && !start) await saveProgress({ ...batch, next: 0 })
      let pending: ReturnType<typeof prefetch> | undefined
      for (const [pos, i] of indices.entries()) {
        if (cancel.value) break
        const e = queue[i]
        busy.value = `导出 ${i + 1} / ${queue.length} · ${e.characterName}`
        try {
          const waiting = performance.now()
          let p: PreparedEntry
          if (kind === 'one') p = original!
          else {
            const result = await (pending ?? prefetch(e.id))
            pending = undefined
            if (cancel.value) break
            if ('error' in result) throw result.error
            p = result.p
            if (p.motionWarning) cached.value.delete(e.id)
            else cached.value.add(e.id)
          }
          if (p.motionWarning) throw Error(p.motionWarning)
          if (video && stage) {
            const loaded = performance.now()
            if (batch) {
              if (pos + 1 < indices.length) pending = prefetch(queue[indices[pos + 1]].id)
              await stage.loadEntry(p)
            }
            if (cancel.value) break
            const file = `${e.id}_${sanitizeFileName(e.characterName)}.${ext(options.format)}`
            const ready = performance.now()
            const result = await render(stage, p, { ...scene, bubbleText: batch ? e.serif : scene.bubbleText },
              { format: options.format, fps, tail: delay, hardware, fast }, join(out, file),
              () => cancel.value, f => (progress.value = (pos + f) / indices.length), controller.signal)
            const t = result.timing
            const elapsed = performance.now() - waiting
            const preparation = batch ? '资源等待 ' + ms(loaded - waiting) + '，音频处理 ' + ms(p.audioMs ?? 0) +
              '，舞台加载 ' + ms(ready - loaded) + '，' : ''
            rows.push(e.id + ' · ' + e.characterName + ' · ' + width + '×' + height + ' · ' + fps + ' 帧/秒 · ' +
              (result.encoder === 'copy' ? '浏览器编码' : result.encoder) + ' · 用时 ' + ms(elapsed) + '\n' +
              preparation + '绘制 ' + ms(t.draw) + '，读取画面 ' + ms(t.read) + '，传输 ' + ms(t.send) +
              '，从绘制到写入文件 ' + ms(t.pipeline) + '，其中收尾 ' + ms(t.finish))
          }
          failed.delete(i)
          done++
        } catch (err) {
          if (cancel.value) break
          if (!batch) throw err
          failed.add(i)
          failures.value.push(`${e.id} · ${e.characterName} · ${err}`)
        }
        // Failed indices remain pending until their final rename succeeds.
        next = Math.max(next, i + 1)
        if (batch) await saveProgress(next === queue.length && !failed.size
          ? null : { ...batch, next, failed: [...failed] })
        progress.value = (pos + 1) / indices.length
        const seconds = Math.ceil((performance.now() - started) / 1000 * (indices.length - pos - 1) / (pos + 1))
        detail.value = `完成 ${done} · 跳过 ${failures.value.length} · 预计剩余 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
      }
      const status = cancel.value ? '已停止' : '导出完成'
      tell(`${status} · ${done}/${queue.length}` + (failures.value.length ? ` · 跳过 ${failures.value.length} 条` : ''), !!failures.value.length)
      return done
    } catch (err) {
      if (cancel.value) tell(`已取消，已完成 ${done}/${queue.length} 条`)
      else {
        exportError = true
        tell(`${busy.value} · ${err}`, true)
      }
    } finally {
      try {
        if (video && stage && original) {
          if (batch) await stage.loadEntry(original)
          await stage.setVisualState(visual.value)
          await stage.seekTo(time.value)
        }
      } catch (e) {
        player.clear()
        tell(String(e), true)
      }
      if (video) {
        const stats = batch ? stage?.batchStats() : undefined
        const memory = stats ? '\n动作与表情复用 ' + stats.hits + ' 次，读取 ' + stats.misses + ' 次。' +
          '结束时背景、动作和备用画面缓冲合计约 ' +
          ((stats.backgroundBytes + stats.motionBytes + stats.frameBytes) / 1048576).toFixed(1) + ' 兆字节。' : ''
        if (batch) stage?.endBatch()
        report.value = (cancel.value ? '已停止' : exportError ? '导出中断' : '本次导出') + ' · 成功 ' + rows.length + ' 条 · 失败 ' +
          (failures.value.length + (exportError && !batch ? 1 : 0)) + ' 条 · 总用时 ' + ms(performance.now() - started) + memory +
          '\n部分步骤同时进行，耗时不能直接相加。\n' + rows.join('\n')
      }
      controller = undefined
      busy.value = ''
    }
  }
  return { report, job, cancelJob, progress, cancel, resumeAt, changes, needsImage, resumeLabel, detail, failures, temporary, cleanTemporary }
}
