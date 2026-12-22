import { describe, expect, it } from 'vitest'
import type { CatalogData, VoiceEntry, VoiceGroup } from './types'
import {
  buildCatalogSearchIndex,
  countGroupEntryMatches,
  entryMatchesInGroup,
  extractCharacterOptions,
  groupMatches,
  highlightSegments,
  searchFlatEntries,
  tokenizeQuery,
} from './search'

function makeEntry(overrides: Partial<VoiceEntry>): VoiceEntry {
  return {
    id: 100,
    characterId: 1,
    characterName: '星乃 一歌',
    unit: 'light_sound',
    unitLabel: 'Leo/need',
    speakerLabel: '星乃 一歌',
    accentColor: '#33AAEE',
    serif: 'テスト台詞',
    voice: 'voice_100',
    motion: 'idle_01',
    expression: 'smile_01',
    assetbundleName: '01ichika',
    publishedAt: 1000,
    closedAt: 2000,
    specialSeasonId: 0,
    modelBundleName: 'live2d/model/01ichika',
    motionBundleName: 'live2d/motion/01ichika',
    voiceBundleName: 'sound/voice/01ichika',
    ...overrides,
  }
}

function makeGroup(overrides: Partial<VoiceGroup>): VoiceGroup {
  return {
    key: 'birthday_2026_020',
    title: '瑞希 2026 誕生日',
    year: 2026,
    targetCharacterId: 20,
    accentColor: '#DDAACC',
    isBirthday: true,
    publishedAt: 1000,
    closedAt: 2000,
    entries: [],
    ...overrides,
  }
}

function makeCatalog(): CatalogData {
  const mizukiBirthday = makeGroup({
    key: 'birthday_2026_020',
    title: '瑞希 2026 誕生日',
    year: 2026,
    targetCharacterId: 20,
    isBirthday: true,
    entries: [
      makeEntry({
        id: 7441,
        characterId: 19,
        characterName: '東雲 絵名',
        unit: 'school_refusal',
        unitLabel: '25時、ナイトコードで。',
        speakerLabel: '東雲 絵名',
        serif: 'お祝いの\nお菓子、用意したわよ',
        voice: 'birthday_2026_020_19',
        motion: 'w-cute-happy01',
        expression: 'face_smile_02',
        assetbundleName: 'v2_19ena_casual',
      }),
      makeEntry({
        id: 7442,
        characterId: 11,
        characterName: '東雲 彰人',
        unit: 'street',
        unitLabel: 'Vivid BAD SQUAD',
        speakerLabel: '東雲 彰人',
        serif: 'ケーキなら姉ちゃんが買ってきたぞ',
        voice: 'birthday_2026_020_11',
        motion: 'w-cool-nod01',
        expression: 'face_normal_01',
        assetbundleName: 'v2_11akito_casual',
      }),
      makeEntry({
        id: 7443,
        characterId: 20,
        characterName: '暁山 瑞希',
        unit: 'school_refusal',
        unitLabel: '25時、ナイトコードで。',
        speakerLabel: '暁山 瑞希',
        serif: 'えへへ、みんなありがとう！',
        voice: 'birthday_2026_020_20',
      }),
    ],
  })

  const mikuHome = makeGroup({
    key: 'home_0_021',
    title: 'ミク · 日常主界面',
    year: 0,
    targetCharacterId: 21,
    isBirthday: false,
    entries: [
      makeEntry({
        id: 5001,
        characterId: 21,
        characterName: '初音 ミク',
        unit: 'piapro',
        unitLabel: 'VIRTUAL SINGER',
        speakerLabel: '初音 ミク',
        serif: '今日も一緒に歌おうね！',
        voice: 'home_21_01',
      }),
      makeEntry({
        id: 5002,
        characterId: 25,
        characterName: 'MEIKO',
        unit: 'piapro',
        unitLabel: 'VIRTUAL SINGER',
        speakerLabel: 'MEIKO',
        serif: 'コーヒーでも淹れようか？',
        voice: 'home_25_01',
      }),
      makeEntry({
        id: 5003,
        characterId: 26,
        characterName: 'KAITO',
        unit: 'piapro',
        unitLabel: 'VIRTUAL SINGER',
        speakerLabel: 'KAITO',
        serif: 'アイス食べるかい？',
        voice: 'home_26_01',
      }),
    ],
  })

  const minoriHome = makeGroup({
    key: 'home_0_005',
    title: 'みのり · 日常主界面',
    year: 0,
    targetCharacterId: 5,
    isBirthday: false,
    entries: [
      makeEntry({
        id: 6001,
        characterId: 5,
        characterName: '花里 みのり',
        unit: 'idol',
        unitLabel: 'MORE MORE JUMP!',
        speakerLabel: '花里 みのり',
        serif: '今日もがんばるぞー！',
        voice: 'home_05_01',
      }),
    ],
  })

  return {
    status: {
      mode: 'public',
      ready: true,
      dataVersion: '5.0.0',
      assetVersion: '5.0.0',
      appVersion: '2.1.1',
      hasLocalServer: false,
      localServerDir: '',
      bundleCount: 10,
    },
    birthdayGroups: [mizukiBirthday],
    otherGroups: [mikuHome, minoriHome],
    costumesByChar: {},
  }
}

describe('Studio search engine', () => {
  const emptyFilters = { characterId: null, unit: null }

  it('supports multi-token AND search across fields', () => {
    const data = makeCatalog()
    const index = buildCatalogSearchIndex(data)
    const g = data.birthdayGroups[0]

    expect(groupMatches(index, g, tokenizeQuery('彰人 ケーキ'), emptyFilters)).toBe(true)
    expect(groupMatches(index, g, tokenizeQuery('2026 瑞希'), emptyFilters)).toBe(true)
    expect(groupMatches(index, g, tokenizeQuery('彰人 ミク'), emptyFilters)).toBe(false)
  })

  it('matches across newlines in dialogue serif', () => {
    const data = makeCatalog()
    const index = buildCatalogSearchIndex(data)
    const g = data.birthdayGroups[0]

    expect(entryMatchesInGroup(index, g, g.entries[0], tokenizeQuery('お祝いのお菓子'))).toBe(true)
  })

  it('indexes motion, expression, assetbundleName, unit, and group key', () => {
    const data = makeCatalog()
    const index = buildCatalogSearchIndex(data)
    const g = data.birthdayGroups[0]

    expect(entryMatchesInGroup(index, g, g.entries[0], tokenizeQuery('w-cute-happy01'))).toBe(true)
    expect(entryMatchesInGroup(index, g, g.entries[0], tokenizeQuery('face_smile_02'))).toBe(true)
    expect(entryMatchesInGroup(index, g, g.entries[0], tokenizeQuery('v2_19ena_casual'))).toBe(true)
    expect(groupMatches(index, g, tokenizeQuery('birthday_2026_020'), emptyFilters)).toBe(true)
  })

  it('normalizes simplified/traditional Chinese and Japanese kanji', () => {
    const data = makeCatalog()
    const index = buildCatalogSearchIndex(data)
    const g = data.birthdayGroups[0]

    expect(entryMatchesInGroup(index, g, g.entries[0], tokenizeQuery('东云 绘名'))).toBe(true)
    expect(entryMatchesInGroup(index, g, g.entries[0], tokenizeQuery('東雲 繪名'))).toBe(true)
    expect(entryMatchesInGroup(index, g, g.entries[2], tokenizeQuery('晓山'))).toBe(true)
    expect(groupMatches(index, g, tokenizeQuery('诞生日'), emptyFilters)).toBe(true)
  })

  it('matches katakana and hiragana interchangeably', () => {
    const data = makeCatalog()
    const index = buildCatalogSearchIndex(data)
    const mikuGroup = data.otherGroups[0]

    expect(entryMatchesInGroup(index, mikuGroup, mikuGroup.entries[0], tokenizeQuery('みく'))).toBe(true)
    expect(entryMatchesInGroup(index, mikuGroup, mikuGroup.entries[1], tokenizeQuery('メイコ'))).toBe(true)
    expect(entryMatchesInGroup(index, data.birthdayGroups[0], data.birthdayGroups[0].entries[1], tokenizeQuery('けーき'))).toBe(true)
  })

  it('matches character nicknames, romaji, and unit abbreviations', () => {
    const data = makeCatalog()
    const index = buildCatalogSearchIndex(data)
    const bday = data.birthdayGroups[0]
    const mikuHome = data.otherGroups[0]
    const minoriHome = data.otherGroups[1]

    expect(entryMatchesInGroup(index, bday, bday.entries[1], tokenizeQuery('akito'))).toBe(true)
    expect(entryMatchesInGroup(index, bday, bday.entries[0], tokenizeQuery('enanan 25h'))).toBe(true)
    expect(entryMatchesInGroup(index, mikuHome, mikuHome.entries[1], tokenizeQuery('大姐 vs'))).toBe(true)
    expect(entryMatchesInGroup(index, mikuHome, mikuHome.entries[2], tokenizeQuery('大哥'))).toBe(true)
    expect(entryMatchesInGroup(index, minoriHome, minoriHome.entries[0], tokenizeQuery('实乃理 mmj'))).toBe(true)
  })

  it('avoids lighting up unrelated entries when searching group-level metadata', () => {
    const data = makeCatalog()
    const index = buildCatalogSearchIndex(data)
    const g = data.birthdayGroups[0]

    // Searching "誕生日" alone matches group metadata, not individual speaker lines unless their text has it
    expect(entryMatchesInGroup(index, g, g.entries[0], tokenizeQuery('誕生日'))).toBe(false)
    // Searching "誕生日 ケーキ" matches only the entry that actually has "ケーキ"
    expect(entryMatchesInGroup(index, g, g.entries[0], tokenizeQuery('誕生日 ケーキ'))).toBe(false)
    expect(entryMatchesInGroup(index, g, g.entries[1], tokenizeQuery('誕生日 ケーキ'))).toBe(true)
    // Numeric entry ID highlights that exact entry
    expect(entryMatchesInGroup(index, g, g.entries[0], tokenizeQuery('7441'))).toBe(true)
    expect(entryMatchesInGroup(index, g, g.entries[1], tokenizeQuery('7441'))).toBe(false)
    expect(countGroupEntryMatches(index, g, tokenizeQuery('东云'), emptyFilters)).toBe(2)
  })

  it('filters groups and flat entries by characterId and unit', () => {
    const data = makeCatalog()
    const index = buildCatalogSearchIndex(data)

    expect(groupMatches(index, data.birthdayGroups[0], [], { characterId: 11, unit: null })).toBe(true)
    expect(groupMatches(index, data.birthdayGroups[0], [], { characterId: 5, unit: null })).toBe(false)
    expect(groupMatches(index, data.otherGroups[0], [], { characterId: null, unit: 'idol' })).toBe(false)
    expect(groupMatches(index, data.otherGroups[1], [], { characterId: null, unit: 'idol' })).toBe(true)

    const hits = searchFlatEntries(index, data.birthdayGroups, 'birthdayGroups', tokenizeQuery('东云'), {
      characterId: null,
      unit: 'school_refusal',
    })
    expect(hits.map((h) => h.entry.id)).toEqual([7441])

    const chars = extractCharacterOptions(data)
    expect(chars.length).toBe(26)
    expect(chars.find((c) => c.id === 19)?.label).toBe('東雲 絵名')
  })

  it('matches group keyword + filter consistently across sidebar count and flat search', () => {
    const data = makeCatalog()
    const index = buildCatalogSearchIndex(data)
    const g = data.birthdayGroups[0]
    expect(countGroupEntryMatches(index, g, tokenizeQuery('誕生日'), { characterId: 19, unit: null })).toBe(1)
    expect(countGroupEntryMatches(index, g, tokenizeQuery('誕生日'), { characterId: null, unit: 'school_refusal' })).toBe(2)
    expect(countGroupEntryMatches(index, g, tokenizeQuery('誕生日'), emptyFilters)).toBe(0)
  })

  it('slices highlight segments accurately across kanji, kana, and merged overlaps', () => {
    expect(highlightSegments('東雲 絵名', tokenizeQuery('东云'))).toEqual([
      { text: '東雲', hit: true },
      { text: ' 絵名', hit: false },
    ])
    expect(highlightSegments('初音 ミク 2026', tokenizeQuery('みく 2026'))).toEqual([
      { text: '初音 ', hit: false },
      { text: 'ミク', hit: true },
      { text: ' ', hit: false },
      { text: '2026', hit: true },
    ])
    expect(highlightSegments('ケーキなら買ってきた', tokenizeQuery('ケーキ キなら'))).toEqual([
      { text: 'ケーキなら', hit: true },
      { text: '買ってきた', hit: false },
    ])
  })
})

it('keeps UTF-16 highlights aligned across emoji', () => {
  const text = '🎉おめでとう！🌟ミク'
  for (const word of ['ミク', 'おめで', '🌟']) {
    const parts = highlightSegments(text, tokenizeQuery(word))
    expect(parts.map(p => p.text).join('')).toBe(text)
    expect(parts.filter(p => p.hit).map(p => p.text)).toEqual([word])
  }
})

it('searches grouped holiday voices by aliases and filters by character/unit accurately', () => {
  const xmasGroup = makeGroup({
    key: 'holiday_2026_christmas',
    title: '2026 圣诞节',
    year: 2026,
    targetCharacterId: 0,
    isBirthday: false,
    entries: [
      makeEntry({
        id: 7462,
        characterId: 1,
        characterName: '星乃 一歌',
        unit: 'light_sound',
        unitLabel: 'Leo/need',
        speakerLabel: '星乃 一歌',
        serif: 'イルミネーション綺麗だね',
        voice: 'system_holiday_008_add2026_001',
      }),
      makeEntry({
        id: 7483,
        characterId: 21,
        characterName: '初音 ミク',
        unit: 'piapro',
        unitLabel: 'VIRTUAL SINGER',
        speakerLabel: '初音 ミク',
        serif: 'メリークリスマス！',
        voice: 'partvoice_20_021_piapro',
      }),
    ],
  })
  const data: CatalogData = {
    status: {
      mode: 'public',
      ready: true,
      dataVersion: '7.2.0.30',
      assetVersion: '7.2.0.30',
      appVersion: '7.2.0',
      hasLocalServer: false,
      localServerDir: '',
      bundleCount: 0,
    },
    birthdayGroups: [],
    otherGroups: [xmasGroup],
    costumesByChar: {},
  }
  const index = buildCatalogSearchIndex(data)
  const noFilter = { characterId: null, unit: null }
  for (const query of ['圣诞', '2026 圣诞', 'christmas']) {
    expect(groupMatches(index, xmasGroup, tokenizeQuery(query), noFilter)).toBe(true)
  }
  expect(groupMatches(index, xmasGroup, [], { characterId: 21, unit: null })).toBe(true)
  expect(groupMatches(index, xmasGroup, [], { characterId: 5, unit: null })).toBe(false)
  expect(groupMatches(index, xmasGroup, tokenizeQuery('christmas'), { characterId: 5, unit: null })).toBe(false)
  expect(
    searchFlatEntries(index, [xmasGroup], 'otherGroups', tokenizeQuery('christmas'), {
      characterId: null,
      unit: 'piapro',
    }).map((h) => h.entry.id),
  ).toEqual([7483])
})
