import type { CatalogData, VoiceEntry, VoiceGroup } from './types'

export interface SearchFilters {
  characterId: number | null
  unit: string | null
}

export interface CatalogSearchIndex {
  entryText: Map<number, string>
  groupMetaText: Map<string, string>
}

export interface HighlightSegment {
  text: string
  hit: boolean
}

export interface FlatEntryHit {
  group: VoiceGroup
  entry: VoiceEntry
  tab: 'birthdayGroups' | 'otherGroups'
}

export interface UnitOption {
  id: string
  label: string
}

export interface CharacterOption {
  id: number
  label: string
}

export const UNIT_OPTIONS: UnitOption[] = [
  { id: 'light_sound', label: 'Leo/need' },
  { id: 'idol', label: 'MORE MORE JUMP!' },
  { id: 'street', label: 'Vivid BAD SQUAD' },
  { id: 'theme_park', label: 'ワンダーランズ×ショウタイム' },
  { id: 'school_refusal', label: '25時、ナイトコードで。' },
  { id: 'piapro', label: 'VIRTUAL SINGER' },
]

export const UNIT_ALIASES: Record<string, string> = {
  light_sound: 'ln l/n leoneed leo/need lns',
  idol: 'mmj moremorejump momojan',
  street: 'vbs vividbadsquad bibibasu',
  theme_park: 'ws wxs wonderland showtime wandasho',
  school_refusal: '25h 25ji n25 niigo nightcord',
  piapro: 'vs virtualsinger vocaloid piapro',
}

export const CHARACTER_ALIASES: Record<number, string> = {
  1: '星乃一歌 一歌 ichika いちか',
  2: '天马咲希 咲希 saki さき',
  3: '望月穗波 望月穂波 穗波 穂波 honami ほなみ',
  4: '日野森志步 日野森志歩 志步 志歩 shiho しほ',
  5: '花里实乃理 花里実乃理 实乃理 実乃理 minori みのり',
  6: '桐谷遥 遥 haruka はるか',
  7: '桃井爱莉 桃井愛莉 爱莉 愛莉 airi あいり',
  8: '日野森雫 雫 shizuku しずく',
  9: '小豆泽心羽 小豆沢こはね 心羽 kohane こはね',
  10: '白石杏 杏 an あん',
  11: '东云彰人 東雲彰人 彰人 akito あきと',
  12: '青柳冬弥 青柳冬彌 冬弥 冬彌 touya toya とうや',
  13: '天马司 天馬司 司 tsukasa つかさ',
  14: '凤笑梦 鳳えむ 笑梦 えむ emu',
  15: '草薙宁宁 草薙寧々 宁宁 寧々 nene ねね',
  16: '神代类 神代類 类 類 rui るい',
  17: '宵崎奏 奏 kanade かなで',
  18: '朝比奈真冬 まふゆ mafuyu 真冬',
  19: '东云绘名 東雲絵名 绘名 絵名 ena えな enanan',
  20: '晓山瑞希 暁山瑞希 瑞希 mizuki みずき',
  21: '初音未来 初音ミク ミク miku みく',
  22: '镜音铃 鏡音リン リン rin りん',
  23: '镜音连 鏡音レン レン len れん',
  24: '巡音流歌 巡音ルカ ルカ luka るか',
  25: 'MEIKO めいこ meiko 大姐',
  26: 'KAITO かいと kaito 大哥',
}

const FALLBACK_CHARACTER_NAMES: Record<number, string> = {
  1: '星乃 一歌',
  2: '天馬 咲希',
  3: '望月 穂波',
  4: '日野森 志歩',
  5: '花里 みのり',
  6: '桐谷 遥',
  7: '桃井 愛莉',
  8: '日野森 雫',
  9: '小豆沢 こはね',
  10: '白石 杏',
  11: '東雲 彰人',
  12: '青柳 冬弥',
  13: '天馬 司',
  14: '鳳 えむ',
  15: '草薙 寧々',
  16: '神代 類',
  17: '宵崎 奏',
  18: '朝比奈 まふゆ',
  19: '東雲 絵名',
  20: '暁山 瑞希',
  21: '初音 ミク',
  22: '鏡音 リン',
  23: '鏡音 レン',
  24: '巡音 ルカ',
  25: 'MEIKO',
  26: 'KAITO',
}

const KANJI_NORMALIZE_MAP: Record<string, string> = {
  东: '東',
  云: '雲',
  绘: '絵',
  繪: '絵',
  晓: '暁',
  曉: '暁',
  马: '馬',
  馬: '馬',
  穗: '穂',
  步: '歩',
  实: '実',
  實: '実',
  爱: '愛',
  泽: '沢',
  澤: '沢',
  宁: '寧',
  类: '類',
  铃: '鈴',
  连: '連',
  樱: '桜',
  诞: '誕',
  纪: '記',
  节: '節',
  话: '話',
  语: '語',
  团: '団',
  團: '団',
  乐: '楽',
  樂: '楽',
  梦: '夢',
  欢: '歓',
  贺: '賀',
  赠: '贈',
  谢: '謝',
  愿: '願',
  願: '願',
  时: '時',
  间: '間',
  間: '間',
  练: '練',
  練: '練',
  习: '習',
  剧: '劇',
  场: '場',
  买: '買',
  卖: '売',
  賣: '売',
  饭: '飯',
  飯: '飯',
  饮: '飲',
  飲: '飲',
  亲: '親',
  树: '樹',
  风: '風',
  風: '風',
  热: '熱',
  凉: '涼',
  岁: '歳',
  歲: '歳',
  圣: '聖',
  过: '過',
  過: '過',
  开: '開',
  開: '開',
  关: '関',
  關: '関',
  终: '終',
  结: '結',
  续: '続',
  續: '続',
  选: '選',
  選: '選',
  决: '決',
  准: '準',
  备: '備',
  计: '計',
  读: '読',
  讀: '読',
  听: '聴',
  聽: '聴',
  说: '説',
  說: '説',
  问: '問',
  觉: '覚',
  覺: '覚',
  见: '見',
  观: '観',
  觀: '観',
  发: '発',
  發: '発',
  变: '変',
  變: '変',
  传: '伝',
  傳: '伝',
  达: '達',
  達: '達',
  应: '応',
  應: '応',
  战: '戦',
  戰: '戦',
  胜: '勝',
  认: '認',
  证: '証',
  證: '証',
  验: '験',
  驗: '験',
  试: '試',
  气: '気',
  氣: '気',
  运: '運',
  運: '運',
  动: '動',
  强: '強',
  轻: '軽',
  輕: '軽',
  长: '長',
  远: '遠',
  遠: '遠',
  广: '広',
  廣: '広',
  满: '満',
  圆: '円',
  圓: '円',
  边: '辺',
  邊: '辺',
  线: '線',
  质: '質',
  数: '数',
  數: '数',
  总: '総',
  總: '総',
  统: '統',
  标: '標',
  编: '編',
  編: '編',
  号: '号',
  码: '碼',
  组: '組',
  织: '織',
  队: '隊',
  隊: '隊',
  员: '員',
  师: '師',
  辈: '輩',
  后: '後',
  对: '対',
  對: '対',
  错: '錯',
  难: '難',
  難: '難',
  简: '簡',
  单: '単',
  單: '単',
  复: '複',
  杂: '雑',
  雜: '雑',
  专: '専',
  專: '専',
  业: '業',
  業: '業',
  词: '詞',
  庆: '慶',
  头: '頭',
  頭: '頭',
  脸: '顔',
  顏: '顔',
  兴: '興',
  紧: '緊',
  张: '張',
  伤: '傷',
  惊: '驚',
  驚: '驚',
  优: '優',
  华: '華',
  丽: '麗',
  麗: '麗',
  闪: '閃',
  灿: '燦',
  烂: '爛',
  辉: '輝',
  迹: '跡',
  忆: '憶',
  约: '約',
  蜡: '蠟',
  烛: '燭',
  儿: '児',
  兒: '児',
  阳: '陽',
  聲: '声',
  學: '学',
  會: '会',
  點: '点',
  係: '係',
  臺: '台',
  體: '体',
  條: '条',
  寫: '写',
  畫: '画',
  萬: '万',
  雙: '双',
  譯: '訳',
  轉: '転',
  還: '還',
  隨: '随',
  靜: '静',
  彌: '弥',
}

/**
 * Normalizes a single Unicode code point 1:1 so character offsets stay aligned
 * for substring highlight slicing.
 */
export function normalizeSearchChar(ch: string): string {
  const code = ch.codePointAt(0)
  if (code === undefined) return ch
  if (code === 0x3000) return ' '
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCodePoint(code - 0xfee0).toLowerCase()
  }
  if (code >= 0x41 && code <= 0x5a) {
    return String.fromCodePoint(code + 0x20)
  }
  if (code >= 0x30a1 && code <= 0x30f6) {
    return String.fromCodePoint(code - 0x60)
  }
  return KANJI_NORMALIZE_MAP[ch] ?? ch
}

export function normalizeSearchText(text: string): string {
  let out = ''
  for (const ch of text) {
    out += normalizeSearchChar(ch)
  }
  return out
}

export function tokenizeQuery(raw: string): string[] {
  const normalized = normalizeSearchText(raw).trim()
  if (!normalized) return []
  const seen = new Set<string>()
  for (const part of normalized.split(/\s+/)) {
    if (part) seen.add(part)
  }
  return [...seen]
}

const EVENT_KEY_ALIASES: [string, string][] = [
  ['christmas', '圣诞 圣诞节 クリスマス christmas xmas'],
  ['halloween', '万圣 万圣节 ハロウィン halloween'],
  ['april_fool', '愚人节 エイプリルフール april fool'],
  ['new_year', '元旦 新年 正月 new year'],
  ['tanabata', '七夕 tanabata'],
  ['white_day', '白色情人节 ホワイトデー white day'],
  ['valentine', '情人节 バレンタイン valentine'],
  ['hinamatsuri', '女儿节 ひな祭り'],
  ['setsubun', '节分 節分'],
  ['year_end', '年末 跨年 大晦日'],
  ['winter', '冬 冬季 winter'],
  ['spring', '春 春季 spring'],
  ['summer', '夏 夏季 summer'],
  ['autumn', '秋 秋季 autumn'],
  ['3rdaniv', '三周年 3周年 3rd anniversary'],
]

export function buildCatalogSearchIndex(data?: CatalogData): CatalogSearchIndex {
  const entryText = new Map<number, string>()
  const groupMetaText = new Map<string, string>()
  if (!data) return { entryText, groupMetaText }

  const allGroups = [...data.birthdayGroups, ...data.otherGroups]
  for (const g of allGroups) {
    const eventAlias = EVENT_KEY_ALIASES.find(([needle]) => g.key.includes(needle))?.[1] ?? ''
    const meta = [
      g.title,
      g.key,
      g.year ? String(g.year) : '',
      g.isBirthday ? '生日 纪念 誕生日 記念日 birthday anniversary' : '日常 季节 主界面 home season',
      eventAlias,
      CHARACTER_ALIASES[g.targetCharacterId] ?? '',
    ]
      .filter(Boolean)
      .join(' ')
    groupMetaText.set(g.key, normalizeSearchText(meta))

    for (const e of g.entries) {
      const text = [
        e.speakerLabel,
        e.characterName,
        e.serif.replace(/\r?\n/g, ''),
        e.voice,
        String(e.id),
        e.motion,
        e.expression,
        e.assetbundleName,
        e.unit,
        e.unitLabel,
        CHARACTER_ALIASES[e.characterId] ?? '',
        UNIT_ALIASES[e.unit] ?? '',
      ]
        .filter(Boolean)
        .join(' ')
      entryText.set(e.id, normalizeSearchText(text))
    }
  }

  return { entryText, groupMetaText }
}

export function extractCharacterOptions(data?: CatalogData): CharacterOption[] {
  const map = new Map<number, string>()
  if (data) {
    for (const g of [...data.birthdayGroups, ...data.otherGroups]) {
      for (const e of g.entries) {
        if (e.characterId >= 1 && e.characterId <= 26 && e.characterName && !map.has(e.characterId)) {
          map.set(e.characterId, e.characterName)
        }
      }
    }
  }
  for (let id = 1; id <= 26; id++) {
    if (!map.has(id) && FALLBACK_CHARACTER_NAMES[id]) {
      map.set(id, FALLBACK_CHARACTER_NAMES[id])
    }
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([id, label]) => ({ id, label }))
}

export function entryMatchesFilters(e: VoiceEntry, filters: SearchFilters): boolean {
  if (filters.characterId !== null && e.characterId !== filters.characterId) return false
  if (filters.unit !== null && e.unit !== filters.unit) return false
  return true
}

function getGroupText(index: CatalogSearchIndex, group: VoiceGroup): string {
  return index.groupMetaText.get(group.key) ?? normalizeSearchText(group.title)
}

function getEntryText(index: CatalogSearchIndex, entry: VoiceEntry): string {
  return (
    index.entryText.get(entry.id) ??
    normalizeSearchText(`${entry.speakerLabel} ${entry.serif.replace(/\r?\n/g, '')} ${entry.voice} ${entry.id}`)
  )
}

export function entryMatchesCombined(
  index: CatalogSearchIndex,
  group: VoiceGroup,
  entry: VoiceEntry,
  tokens: string[],
  filters: SearchFilters,
): boolean {
  if (!entryMatchesFilters(entry, filters)) return false
  if (!tokens.length) return true
  const gText = getGroupText(index, group)
  const eText = getEntryText(index, entry)
  return tokens.every(t => eText.includes(t) || gText.includes(t))
}

export function entryMatchesInGroup(
  index: CatalogSearchIndex,
  group: VoiceGroup,
  entry: VoiceEntry,
  tokens: string[],
): boolean {
  if (!tokens.length) return false
  const eText = getEntryText(index, entry)
  if (tokens.every((t) => eText.includes(t))) return true
  const gText = getGroupText(index, group)
  return tokens.every(t => eText.includes(t) || gText.includes(t)) &&
    tokens.some(t => eText.includes(t))
}

export function groupMatches(
  index: CatalogSearchIndex,
  group: VoiceGroup,
  tokens: string[],
  filters: SearchFilters,
): boolean {
  const hasFilters = filters.characterId !== null || filters.unit !== null
  if (!tokens.length && !hasFilters) return true
  if (group.entries.some((e) => entryMatchesCombined(index, group, e, tokens, filters))) return true
  if (filters.unit === null && (filters.characterId === null || group.targetCharacterId === filters.characterId)) {
    if (!tokens.length && filters.characterId === group.targetCharacterId) return true
    const gText = getGroupText(index, group)
    if (tokens.length > 0 && tokens.every((t) => gText.includes(t))) return true
  }
  return false
}

export function countGroupEntryMatches(
  index: CatalogSearchIndex,
  group: VoiceGroup,
  tokens: string[],
  filters: SearchFilters,
): number {
  if (!tokens.length) return 0
  let count = 0
  for (const e of group.entries) {
    if (!entryMatchesFilters(e, filters)) continue
    if (entryMatchesInGroup(index, group, e, tokens)) count++
  }
  return count
}

export function searchFlatEntries(
  index: CatalogSearchIndex,
  groups: VoiceGroup[],
  tab: 'birthdayGroups' | 'otherGroups',
  tokens: string[],
  filters: SearchFilters,
): FlatEntryHit[] {
  const hits: FlatEntryHit[] = []
  for (const group of groups) {
    for (const entry of group.entries) {
      if (entryMatchesCombined(index, group, entry, tokens, filters)) {
        hits.push({ group, entry, tab })
      }
    }
  }
  return hits
}

export function highlightSegments(text: string, tokens: string[]): HighlightSegment[] {
  if (!text || !tokens.length) return text ? [{ text, hit: false }] : []
  const normChars: string[] = []
  const offsets: [number, number][] = []
  let idx = 0
  for (const ch of text) {
    const end = idx + ch.length
    const normalized = normalizeSearchChar(ch)
    normChars.push(normalized)
    for (let i = 0; i < normalized.length; i++) offsets.push([idx, end])
    idx = end
  }
  const normStr = normChars.join('')
  const spans: [number, number][] = []

  for (const rawToken of tokens) {
    const token = rawToken.trim()
    if (!token) continue
    let pos = 0
    while (pos <= normStr.length - token.length) {
      const found = normStr.indexOf(token, pos)
      if (found === -1) break
      const startOffset = offsets[found][0]
      const endOffset = offsets[found + token.length - 1][1]
      spans.push([startOffset, endOffset])
      pos = found + token.length
    }
  }

  if (!spans.length) return [{ text, hit: false }]

  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: [number, number][] = [spans[0]]
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1]
    const curr = spans[i]
    if (curr[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], curr[1])
    } else {
      merged.push(curr)
    }
  }

  const result: HighlightSegment[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) {
      result.push({ text: text.slice(cursor, start), hit: false })
    }
    result.push({ text: text.slice(start, end), hit: true })
    cursor = end
  }
  if (cursor < text.length) {
    result.push({ text: text.slice(cursor), hit: false })
  }
  return result
}
