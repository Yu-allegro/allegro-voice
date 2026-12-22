import type { AppInfo, AppConfig, CatalogData, PreparedEntry, ExportFormat } from './lib/types'
import { limitedPass } from './stage/glPass'
import { canvasColor, type VideoColor } from './videoColor'
import { canvasCodec } from './stage/canvasEncoder'
import { sharedFrames } from './stage/rawFrames'
import { frameCount } from './lib/timeline'
import type { Checkpoint } from './lib/batch'
import type { VoiceStageEngine, StageVisualState } from './stage/VoiceStageEngine'
type Invoke = <T>(name: string, args?: object, options?: { headers: Record<string, string> }) => Promise<T>
export const invoke: Invoke = (window as unknown as { __TAURI__: { core: { invoke: Invoke } } }).__TAURI__.core
  .invoke
export function downloadChannel(receive: (bytes: number) => void) {
  const { Channel } = (window as unknown as { __TAURI__: { core: {
    Channel: new () => { onmessage: (bytes: number) => void }
  } } }).__TAURI__.core
  const progress = new Channel()
  progress.onmessage = receive
  return progress
}
export type Config = AppConfig
export type Info = AppInfo & {
  smoke: boolean
  smokeImport: boolean
  smokeGroup: boolean
  smokeColor: boolean
  smokeBench: boolean
  smokeStress: boolean
  smokeBrowse: boolean
  stressCount: number
  checkpoint: Checkpoint | null
}
export const call = <T>(op: string, args: object = {}) => invoke<T>('native', { op, args })
export const catalog = (mode?: string) => call<CatalogData>(mode ? 'sync' : 'catalog', { mode })
export const prepare = (entryId: number, costumeBundle = '') =>
  call<PreparedEntry>('prepare', { entryId, costumeBundle })
export const pick = (kind: string, title: string) =>
  invoke<{ path?: string; dataUrl?: string; hash?: string }>('pick', { kind, title })
export const ext = (format: ExportFormat) => format.split('_')[0]
export const join = (a: string, b: string) => a.replace(/[\\/]+$/, '') + '\\' + b
export { frames } from './lib/frames'
export type Output = { format: ExportFormat; fps: number; hardware: boolean; tail: number; fast?: boolean; binaryOnly?: boolean }
export async function render(
  engine: VoiceStageEngine,
  p: PreparedEntry,
  visual: StageVisualState,
  options: Output,
  outputPath: string,
  cancelled: () => boolean,
  progress: (value: number) => void,
  signal?: AbortSignal,
) {
  if (p.motionWarning) throw Error(p.motionWarning)
  if (!p.motionUrl || (p.entry.expression && !p.expressionUrl)) {
    throw Error(`语音 ${p.entry.id} 动作或表情缺失，请重新缓存`)
  }
  const { width, height } = visual.viewport,
    { format, fps, hardware, tail } = options
  const totalFrames = frameCount(p.lipSync.durationSec, tail, fps)
  await engine.setVisualState({ ...visual, bgPreset: format === 'mp4' ? visual.bgPreset : 'transparent' })
  const timing = { draw: 0, read: 0, send: 0, pipeline: 0, finish: 0 }
  const run = async (
    codec?: VideoEncoderConfig,
    encodedColor?: VideoColor,
    transform?: (source: HTMLCanvasElement) => HTMLCanvasElement,
  ) => {
    const { jobId, encoder, sharedStride } = await call<{ jobId: string; encoder: string; sharedStride: number }>('start', {
      width,
      height,
      fps,
      format,
      hardware,
      encodedColor,
      audioPath: p.voicePath,
      outputPath,
      totalFrames,
    })
    let cancelling: Promise<unknown> | undefined
    const abort = () => cancelling ??= call('cancel', { jobId }).catch(console.error)
    const onAbort = () => { void abort() }
    signal?.addEventListener('abort', onAbort, { once: true })
    let shared: Awaited<ReturnType<typeof sharedFrames>>
    const pipelineStart = performance.now()
    let frame = 0
    try {
      if (cancelled()) throw Error('已取消导出')
      if (!codec && !options.binaryOnly) shared = await sharedFrames(jobId, sharedStride, () => invoke('share_frames', { jobId }))
      await engine.exportFrames({
        timing,
        slots: shared?.slots,
        width,
        height,
        fps,
        totalFrames,
        codec,
        transform,
        lipSync: p.lipSync,
        unpremultiplyAlpha: format !== 'mp4',
        isCancelled: cancelled,
        onProgress: (f, n) => progress(f / n),
        onBatch: async (bytes, n) => {
          const sent = performance.now()
          if (shared) await call<void>('shared', { jobId, frame })
          else await invoke<void>('frames', bytes, {
            headers: { 'x-job': jobId, 'x-frames': String(n), 'x-first': String(frame) },
          })
          timing.send += performance.now() - sent
          frame += n
        },
      })
      if (cancelled()) throw Error('已取消导出')
      const finish = performance.now()
      const result = await call<{ frames: number; bytes: number; elapsedSec: number }>('finish', { jobId })
      timing.finish += performance.now() - finish
      return { ...result, timing, encoder, format, encodedColor, shared: !!shared }
    } catch (e) {
      await abort()
      throw e
    } finally {
      timing.pipeline += performance.now() - pipelineStart
      signal?.removeEventListener('abort', onAbort)
      shared?.close()
    }
  }
  const codec = hardware && format === 'mp4' ? await canvasCodec(width, height, fps) : undefined
  const profile = codec && (await canvasColor(codec))
  if (cancelled()) throw Error('已取消导出')
  if (!codec || !profile) return run()
  // Verify the converted color bars before relying on hardware. Non-709 or
  // unrecognized drivers use FFmpeg's explicit RGBA -> limited BT.709 path.
  const pass = !options.fast && profile === 'full709' ? limitedPass(width, height) : undefined
  try {
    if (options.fast || profile === 'limited709') return await run(codec, profile)
    if (pass && (await canvasColor(codec, pass.convert)) === 'limited709') {
      return await run(codec, 'limited709', pass.convert)
    }
  } catch (e) {
    if (cancelled() || !(e instanceof DOMException || String(e).includes('显卡未返回全部画面'))) throw e
    progress(0)
  } finally {
    pass?.close()
  }
  return run()
}
