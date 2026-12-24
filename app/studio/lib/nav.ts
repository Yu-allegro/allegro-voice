import type { VoiceEntry, VoiceGroup } from './types'
import {
  entryMatchesCombined,
  entryMatchesInGroup,
  type CatalogSearchIndex,
  type SearchFilters,
} from './search'

export function nextTabIndex(current: number, count: number, key: string): number {
  if (count <= 0) return -1
  switch (key) {
    case 'ArrowRight': return (current + 1) % count
    case 'ArrowLeft': return (current + count - 1) % count
    case 'Home': return 0
    case 'End': return count - 1
    default: return -1
  }
}

export function nextEntryIndex(ids: number[], currentId: number | undefined, sign: number): number {
  if (!ids.length) return -1
  const idx = ids.indexOf(currentId ?? -1)
  if (idx === -1) return sign > 0 ? 0 : ids.length - 1
  return (idx + sign + ids.length) % ids.length
}

export function matchesTake(
  index: CatalogSearchIndex,
  group: VoiceGroup | undefined,
  entry: VoiceEntry,
  tokens: string[],
  filters: SearchFilters,
): boolean {
  if (!group) return false
  if (filters.characterId !== null || filters.unit !== null) {
    return entryMatchesCombined(index, group, entry, tokens, filters)
  }
  return entryMatchesInGroup(index, group, entry, tokens)
}
