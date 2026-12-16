export function sanitizeFileName(input: string) {
  const clean = input.replace(/[\p{Cc}<>:"/\\|?*]/gu, '_').trim().replace(/[.\s]+$/u, '')
  if (!clean) return '_'
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)\s*(?:\.|$)/i.test(clean)
    ? '_' + clean : clean
}

export function normalizeTail(value: number, previous: number) {
  return Number.isFinite(value) ? Math.max(0, Math.min(60, value)) : previous
}
