import type { BackgroundPreset, ExportFormat, VoiceGroup } from './types'

export interface BatchSettings {
  width: number
  height: number
  fps: number
  tail: number
  bgPreset: BackgroundPreset
  customHash?: string
  showBubble: boolean
  zoom: number
  offsetX: number
  offsetY: number
  hardware: boolean
  fast: boolean
}

export function differences(saved: BatchSettings | undefined, current: BatchSettings) {
  if (!saved) return ['旧进度未记录画面参数']
  const fields = {
    width: '画幅', height: '画幅', fps: '帧率', tail: '尾延', bgPreset: '背景',
    customHash: '自定义图片', showBubble: '气泡', zoom: '缩放', offsetX: '位置', offsetY: '位置',
    hardware: '硬件编码', fast: '色彩模式',
  }
  return [...new Set((Object.keys(fields) as (keyof BatchSettings)[])
    .filter(k => saved[k] !== current[k]).map(k => fields[k]))]
}

export interface Checkpoint {
  settings?: BatchSettings
  failed?: number[]
  key: string
  directory: string
  format: ExportFormat
  version: string
  ids: number[]
  next: number
}

function validSettings(s: BatchSettings) {
  return !!s && Number.isInteger(s.width) && Number.isInteger(s.height)
    && s.width >= 16 && s.height >= 16 && s.width <= 3840 && s.height <= 3840
    && [30, 60].includes(s.fps) && Number.isFinite(s.tail) && s.tail >= 0 && s.tail <= 60
    && ['archive', 'home', 'transparent', 'green', 'blue', 'custom'].includes(s.bgPreset)
    && (s.bgPreset !== 'custom' || typeof s.customHash === 'string' && /^[a-f0-9]{64}$/.test(s.customHash))
    && Number.isFinite(s.zoom) && s.zoom >= 0.3 && s.zoom <= 3
    && Number.isFinite(s.offsetX) && Number.isFinite(s.offsetY)
    && [s.showBubble, s.hardware, s.fast].every(v => typeof v === 'boolean')
}

// next can equal the queue length only if earlier failures remain to retry.
export function resumeIndex(
  last: Checkpoint | null, group: VoiceGroup | undefined, directory: string,
  format: ExportFormat, version: string,
) {
  if (!group || !last || last.key !== group.key || last.directory !== directory ||
      last.format !== format || last.version !== version || !Number.isInteger(last.next) ||
      (last.settings !== undefined && !validSettings(last.settings)) ||
      last.next < 1 || last.next > group.entries.length || !Array.isArray(last.ids) ||
      (last.failed !== undefined && (!Array.isArray(last.failed) ||
        last.failed.some(i => !Number.isInteger(i) || i < 0 || i >= last.next))) ||
      (last.next === group.entries.length && !last.failed?.length) ||
      last.ids.length !== group.entries.length ||
      !group.entries.every((entry, i) => entry.id === last.ids[i])) return 0
  return last.next
}
