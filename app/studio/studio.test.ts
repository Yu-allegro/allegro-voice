import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { characterAvatarUrl, themeFor } from './theme'
import { useUpdates } from './updates'
import { identifyLuma } from './videoColor'
import { nextEntryIndex, nextTabIndex } from './lib/nav'
import {
  ONBOARDING_STEP_COUNT,
  ONBOARDING_STORAGE_KEY,
  clampOnboardingStep,
  markOnboardingSeen,
  shouldShowOnboarding,
} from './onboarding'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('./native', () => ({ invoke, downloadChannel: (receive: (bytes: number) => void) => { receive(5); return 1 } }))

describe('Studio character colors', () => {
  const guest = { accentColor: '#00BBDD' }

  it.each(['#99EEDD', '#33CCBB'])('keeps the birthday or anniversary color %s across speakers', (accentColor) => {
    const group = { isBirthday: true, accentColor }
    expect(themeFor(group, undefined, false)['--character']).toBe(accentColor)
    expect(themeFor(group, guest, true)['--character']).toBe(accentColor)
  })

  it('follows the daily or seasonal entry and adapts pale text to the theme', () => {
    const group = { isBirthday: false, accentColor: '#99EEDD' }
    expect(themeFor(group, guest, false)['--character']).toBe(guest.accentColor)
    const entry = { accentColor: '#FFEE11' }
    const light = themeFor(group, entry, false)
    const dark = themeFor(group, entry, true)
    expect(light['--character']).toBe(entry.accentColor)
    expect(light['--a']).not.toBe(dark['--a'])
    expect(dark['--button-ink']).toBe('#070b14')
  })

  it('resolves chibi avatar URLs only for valid character IDs 1..26', () => {
    expect(characterAvatarUrl(1)).toBe('./game-ui/chibi/chr_1.png')
    expect(characterAvatarUrl(8)).toBe('./game-ui/chibi/chr_8.png')
    expect(characterAvatarUrl(26)).toBe('./game-ui/chibi/chr_26.png')
    expect(characterAvatarUrl(0)).toBeNull()
    expect(characterAvatarUrl(27)).toBeNull()
    expect(characterAvatarUrl(-1)).toBeNull()
    expect(characterAvatarUrl(1.5)).toBeNull()
    expect(characterAvatarUrl(Number.NaN)).toBeNull()
  })
})

describe('Studio updates', () => {
  const release = { version: '2.0.0-alpha.5', digest: 'a'.repeat(64), notes: '', size: 10 }

  beforeEach(() => {
    vi.stubGlobal('localStorage', {})
    invoke.mockReset()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('remembers opt-in and never installs during a check', async () => {
    const updates = useUpdates()
    expect(updates.automatic.value).toBe(false)
    updates.automatic.value = true
    await nextTick()
    expect(useUpdates().automatic.value).toBe(true)
    invoke.mockResolvedValueOnce(release)
    await Promise.all([updates.checkUpdate(), updates.checkUpdate()])
    expect(invoke.mock.calls).toEqual([['check_update']])
    expect(updates.release.value).toEqual(release)
    invoke.mockRejectedValueOnce('offline')
    await updates.checkUpdate()
    await updates.installUpdate()
    expect(updates.message.value).toBe('offline')
    expect(updates.release.value).toBeUndefined()
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('pins the confirmed version and digest, blocks duplicate installs and unlocks on failure', async () => {
    const updates = useUpdates()
    invoke.mockResolvedValueOnce(release).mockRejectedValueOnce('verification failed')
    await updates.checkUpdate()
    await Promise.all([updates.installUpdate(), updates.installUpdate(), updates.checkUpdate()])
    expect(invoke.mock.calls).toEqual([
      ['check_update'],
      ['install_update', { version: release.version, digest: release.digest, progress: 1 }],
    ])
    expect(updates.downloaded.value).toBe(5)
    expect(updates.installing.value).toBe(false)
    expect(updates.message.value).toBe('verification failed')
  })
})

describe('Studio onboarding state', () => {
  function memoryStorage(initial: Record<string, string> = {}) {
    const map = new Map(Object.entries(initial))
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
    }
  }

  it('shows once on first normal launch, never in smoke mode, and stays hidden after dismissal', () => {
    const storage = memoryStorage()
    expect(shouldShowOnboarding(false, storage)).toBe(true)
    expect(shouldShowOnboarding(true, storage)).toBe(false)
    markOnboardingSeen(storage)
    expect(storage.getItem(ONBOARDING_STORAGE_KEY)).toBe('1')
    expect(shouldShowOnboarding(false, storage)).toBe(false)
  })

  it('clamps step indices within valid onboarding bounds', () => {
    expect(clampOnboardingStep(-1)).toBe(0)
    expect(clampOnboardingStep(1.8)).toBe(1)
    expect(clampOnboardingStep(99)).toBe(ONBOARDING_STEP_COUNT - 1)
    expect(clampOnboardingStep(Number.NaN)).toBe(0)
  })
})

describe('nextTabIndex', () => {
  it('moves left and right and wraps at both ends', () => {
    expect(nextTabIndex(1, 3, 'ArrowRight')).toBe(2)
    expect(nextTabIndex(2, 3, 'ArrowRight')).toBe(0)
    expect(nextTabIndex(1, 3, 'ArrowLeft')).toBe(0)
    expect(nextTabIndex(0, 3, 'ArrowLeft')).toBe(2)
  })
  it('jumps to the first and last tabs', () => {
    expect(nextTabIndex(1, 4, 'Home')).toBe(0)
    expect(nextTabIndex(1, 4, 'End')).toBe(3)
  })
  it('ignores unrelated keys and empty lists', () => {
    expect(nextTabIndex(1, 3, 'Tab')).toBe(-1)
    expect(nextTabIndex(0, 0, 'ArrowRight')).toBe(-1)
    expect(nextTabIndex(0, 0, 'Home')).toBe(-1)
  })
})

describe('Video luma identification and take navigation', () => {
  it('identifies all four video color profiles within tolerance', () => {
    expect(identifyLuma([0, 255, 54, 182, 18])).toBe('full709')
    expect(identifyLuma([16, 235, 63, 173, 32])).toBe('limited709')
    expect(identifyLuma([21, 230, 58, 178, 27])).toBe('limited709')
    expect(identifyLuma([0, 255, 76, 150, 29])).toBe('full601')
    expect(identifyLuma([16, 235, 81, 145, 41])).toBe('limited601')
    expect(identifyLuma([22, 235, 63, 173, 32])).toBeUndefined()
  })
  it('wraps navigation cleanly even when active take is filtered out', () => {
    expect(nextEntryIndex([], 1, 1)).toBe(-1)
    expect(nextEntryIndex([10, 20, 30], 99, -1)).toBe(2)
    expect(nextEntryIndex([10, 20, 30], 99, 1)).toBe(0)
    expect(nextEntryIndex([10, 20, 30], 10, -1)).toBe(2)
    expect(nextEntryIndex([10, 20, 30], 30, 1)).toBe(0)
  })
})
