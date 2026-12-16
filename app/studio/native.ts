import type { AppInfo, AppConfig, CatalogData, PreparedEntry, ExportFormat } from './lib/types'
import { limitedPass } from './limitedPass'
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
export const frames = [
  { name: '横屏 · 1080p', width: 1920, height: 1080 },
  { name: '横屏 · 2K', width: 2560, height: 1440 },
  { name: '横屏 · 4K', width: 3840, height: 2160 },
  { name: '竖屏 · 970 × 1920', width: 970, height: 1920 },
  { name: '生日 · 16:25', width: 1024, height: 1600 },
]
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
  const run = async (
    codec?: VideoEncoderConfig,
    encodedColor?: VideoColor,
    transform?: (source: HTMLCanvasElement) => HTMLCanvasElement,
  ) => {
    const { jobId, encoder } = await call<{ jobId: string; encoder: string }>('start', {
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
    const abort = () => call('cancel', { jobId }).catch(() => {})
    signal?.addEventListener('abort', abort, { once: true })
    let shared: Awaited<ReturnType<typeof sharedFrames>>
    let frame = 0
    try {
      if (cancelled()) throw Error('已取消导出')
      if (!codec && !options.binaryOnly) shared = await sharedFrames(jobId, width * height * 4, () => invoke('share_frames', { jobId }))
      await engine.exportFrames({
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
          if (shared) await call<void>('shared', { jobId, frame })
          else await invoke<void>('frames', bytes, {
            headers: { 'x-job': jobId, 'x-frames': String(n), 'x-first': String(frame) },
          })
          frame += n
        },
      })
      if (cancelled()) throw Error('已取消导出')
      const result = await call<{ frames: number; bytes: number; elapsedSec: number }>('finish', { jobId })
      return { ...result, encoder, format, encodedColor, shared: !!shared }
    } catch (e) {
      await abort()
      throw e
    } finally {
      signal?.removeEventListener('abort', abort)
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
