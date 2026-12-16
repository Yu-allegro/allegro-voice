import type { VoiceEntry, VoiceGroup } from './lib/types'

// Retain the exact support color on the large controls. Use a higher-contrast
// variant for small text, especially for yellow and pastel character colors.
function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map((n) => {
    const v = n / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return r * 0.2126 + g * 0.7152 + b * 0.0722
}
export function themeFor(
  group: Pick<VoiceGroup, 'isBirthday' | 'accentColor'> | undefined,
  entry: Pick<VoiceEntry, 'accentColor'> | undefined,
  dark: boolean,
) {
  const owner = group?.isBirthday ? group : (entry ?? group)
  const color = owner?.accentColor || '#29bba8'
  const rgb = [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16))
  const lightButton = luminance(rgb) > 0.18
  let text = rgb
  for (let step = 1; step <= 20; step++) {
    if (dark ? luminance(text) >= 0.38 : luminance(text) <= 0.125) break
    text = rgb.map((n) => Math.round(n + (((dark ? 255 : 0) - n) * step) / 20))
  }
  return {
    '--character': color,
    '--a': `rgb(${text.join(' ')})`,
    '--button-ink': lightButton ? '#070b14' : '#ffffff',
    '--button-hover': lightButton ? '#ffffff' : '#000000',
  }
}

export const CHARACTER_AVATAR_MAX_ID = 26

export function characterAvatarUrl(characterId: number): string | null {
  if (!Number.isInteger(characterId) || characterId < 1 || characterId > CHARACTER_AVATAR_MAX_ID) return null
  return `./game-ui/chibi/chr_${characterId}.png`
}
