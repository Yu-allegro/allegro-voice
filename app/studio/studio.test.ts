import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { themeFor } from './theme'
import { useUpdates } from './updates'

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
