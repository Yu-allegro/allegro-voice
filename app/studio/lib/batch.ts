import type { ExportFormat, VoiceGroup } from './types'

export interface Checkpoint {
  key: string
  directory: string
  format: ExportFormat
  version: string
  ids: number[]
  next: number
}

// A checkpoint only offers a starting position. Starting a fresh export
// always renders the entire group, even when matching files already exist.
export function resumeIndex(
  last: Checkpoint | null, group: VoiceGroup | undefined, directory: string,
  format: ExportFormat, version: string,
) {
  if (!group || !last || last.key !== group.key || last.directory !== directory ||
      last.format !== format || last.version !== version || !Number.isInteger(last.next) ||
      last.next < 1 || last.next >= group.entries.length || !Array.isArray(last.ids) ||
      last.ids.length !== group.entries.length ||
      !group.entries.every((entry, i) => entry.id === last.ids[i])) return 0
  return last.next
}
