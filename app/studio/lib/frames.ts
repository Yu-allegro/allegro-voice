const standard = { defaultZoom: 1.2, defaultOffsetY: 0, defaultShowBubble: true }
export const frames = [
  { ...standard, id: 'landscape_1080p', name: '横屏 · 1080p', width: 1920, height: 1080 },
  { ...standard, id: 'landscape_2k', name: '横屏 · 2K', width: 2560, height: 1440 },
  { ...standard, id: 'landscape_4k', name: '横屏 · 4K', width: 3840, height: 2160 },
  { ...standard, id: 'portrait_970', name: '竖屏 · 970 × 1920', width: 970, height: 1920 },
  { ...standard, id: 'portrait_1080p', name: '竖屏 · 1080p (9:16)', width: 1080, height: 1920 },
  { id: 'birthday_16_25', name: '生日 · 16:25', width: 1024, height: 1600,
    defaultZoom: 1.09, defaultOffsetY: 12, defaultShowBubble: false },
] as const
export type FrameId = typeof frames[number]['id']
const legacy = ['landscape_1080p', 'landscape_2k', 'landscape_4k', 'portrait_970', 'birthday_16_25'] as const
export function frameId(value?: string): FrameId {
  if (value && /^[0-4]$/.test(value)) return legacy[Number(value)]
  return frames.find(f => f.id === value)?.id ?? 'landscape_1080p'
}
