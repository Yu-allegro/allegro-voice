import type { CatalogData, VoiceEntry, VoiceGroup } from './types'

export interface SearchFilters { characterId: number | null; unit: string | null }
export interface CatalogSearchIndex { entryText: Map<number, string>; groupMetaText: Map<string, string> }
export interface HighlightSegment { text: string; hit: boolean }
export interface FlatEntryHit { group: VoiceGroup; entry: VoiceEntry; tab: 'birthdayGroups' | 'otherGroups' }
export interface UnitOption { id: string; label: string }
export interface CharacterOption { id: number; label: string }

export const EMPTY_SEARCH_INDEX: CatalogSearchIndex = { entryText: new Map(), groupMetaText: new Map() }

export const UNIT_OPTIONS: UnitOption[] = [
  { id: 'light_sound', label: 'Leo/need' },
  { id: 'idol', label: 'MORE MORE JUMP!' },
  { id: 'street', label: 'Vivid BAD SQUAD' },
  { id: 'theme_park', label: 'ワンダーランズ×ショウタイム' },
  { id: 'school_refusal', label: '25時、ナイトコードで。' },
  { id: 'piapro', label: 'VIRTUAL SINGER' },
]

const UNIT_ALIASES: Record<string, string> = {
  light_sound: 'ln l/n leoneed leo/need lns',
  idol: 'mmj moremorejump momojan',
  street: 'vbs vividbadsquad bibibasu',
  theme_park: 'ws wxs wonderland showtime wandasho',
  school_refusal: '25h 25ji n25 niigo nightcord',
  piapro: 'vs virtualsinger vocaloid piapro',
}

const CHARACTER_ALIASES: Record<number, string> = {
  1: '星乃一歌 一歌 ichika いちか', 2: '天马咲希 咲希 saki さき',
  3: '望月穗波 望月穂波 穗波 穂波 honami ほなみ', 4: '日野森志步 日野森志歩 志步 志歩 shiho しほ',
  5: '花里实乃理 花里実乃理 实乃理 実乃理 minori みのり', 6: '桐谷遥 遥 haruka はるか',
  7: '桃井爱莉 桃井愛莉 爱莉 愛莉 airi あいり', 8: '日野森雫 雫 shizuku しずく',
  9: '小豆泽心羽 小豆沢こはね 心羽 kohane こはね', 10: '白石杏 杏 an あん',
  11: '东云彰人 東雲彰人 彰人 akito あきと', 12: '青柳冬弥 青柳冬彌 冬弥 冬彌 touya toya とうや',
  13: '天马司 天馬司 司 tsukasa つかさ', 14: '凤笑梦 鳳えむ 笑梦 えむ emu',
  15: '草薙宁宁 草薙寧々 宁宁 寧々 nene ねね', 16: '神代类 神代類 类 類 rui るい',
  17: '宵崎奏 奏 kanade かなで', 18: '朝比奈真冬 まふゆ mafuyu 真冬',
  19: '东云绘名 東雲絵名 绘名 絵名 ena えな enanan', 20: '晓山瑞希 暁山瑞希 瑞希 mizuki みずき',
  21: '初音未来 初音ミク ミク miku みく', 22: '镜音铃 鏡音リン リン rin りん',
  23: '镜音连 鏡音レン レン len れん', 24: '巡音流歌 巡音ルカ ルカ luka るか',
  25: 'MEIKO めいこ meiko 大姐', 26: 'KAITO かいと kaito 大哥',
}

const FALLBACK_CHARACTER_NAMES: Record<number, string> = {
  1: '星乃 一歌', 2: '天馬 咲希', 3: '望月 穂波', 4: '日野森 志歩', 5: '花里 みのり',
  6: '桐谷 遥', 7: '桃井 愛莉', 8: '日野森 雫', 9: '小豆沢 こはね', 10: '白石 杏',
  11: '東雲 彰人', 12: '青柳 冬弥', 13: '天馬 司', 14: '鳳 えむ', 15: '草薙 寧々',
  16: '神代 類', 17: '宵崎 奏', 18: '朝比奈 まふゆ', 19: '東雲 絵名', 20: '暁山 瑞希',
  21: '初音 ミク', 22: '鏡音 リン', 23: '鏡音 レン', 24: '巡音 ルカ', 25: 'MEIKO', 26: 'KAITO',
}

// Compact [source, target] pairs converting simplified/traditional kanji to Japanese shinjitai.
const KANJI_PAIRS =
  '东東云雲绘絵繪絵晓暁曉暁马馬穗穂步歩实実實実爱愛泽沢澤沢宁寧类類铃鈴连連' +
  '樱桜诞誕纪記节節话話语語团団團団乐楽樂楽梦夢欢歓贺賀赠贈谢謝愿願时時习習' +
  '剧劇场場买買卖売賣売亲親树樹热熱凉涼岁歳歲歳圣聖过過关關终終结結续続續続' +
  '决決准準備備计計读読讀読听聴聽聴说説說説问問觉覚覺覚见見观観觀観发発發発' +
  '变変變変传伝傳伝应応應応战戦戰戦胜勝认認証証證証验験驗験试試气気氣気动動' +
  '强強轻軽輕軽长長广広廣広满満圆円圓円边辺邊辺线線质質數数总総總総统統标標' +
  '码碼组組织織队隊员員师師辈輩后後对対對対错錯难難简簡单単單単复複杂雑雜雑' +
  '专専專専词詞庆慶脸顔顏顔兴興紧緊张張伤傷优優华華闪閃灿燦烂爛辉輝迹跡忆憶' +
  '约約蜡蠟烛燭儿児兒児阳陽聲声學学会會點点臺台體体條条寫写畫画萬万雙双譯訳' +
  '轉転隨随靜静彌弥'

const KANJI_CODE_MAP = new Map<number, string>()
for (let i = 0; i < KANJI_PAIRS.length; i += 2) {
  KANJI_CODE_MAP.set(KANJI_PAIRS.charCodeAt(i), KANJI_PAIRS[i + 1])
}

function normalizeSearchChar(ch: string): string {
  const code = ch.codePointAt(0)
  if (code === undefined) return ch
  if (code === 0x3000) return ' '
  if (code >= 0xff01 && code <= 0xff5e) {
    const ascii = code - 0xfee0
    return String.fromCharCode(ascii >= 0x41 && ascii <= 0x5a ? ascii + 0x20 : ascii)
  }
  if (code >= 0x41 && code <= 0x5a) return String.fromCharCode(code + 0x20)
  if (code >= 0x30a1 && code <= 0x30f6) return String.fromCharCode(code - 0x60)
  return KANJI_CODE_MAP.get(code) ?? ch
}

export function normalizeSearchText(text: string): string {
  const len = text.length
  let out = ''
  let last = 0
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i)
    let repl: string | undefined
    if (c >= 0x41 && c <= 0x5a) {
      repl = String.fromCharCode(c + 0x20)
    } else if (c >= 0x30a1 && c <= 0x30f6) {
      repl = String.fromCharCode(c - 0x60)
    } else if (c === 0x3000) {
      repl = ' '
    } else if (c >= 0xff01 && c <= 0xff5e) {
      const ascii = c - 0xfee0
      repl = String.fromCharCode(ascii >= 0x41 && ascii <= 0x5a ? ascii + 0x20 : ascii)
    } else if (c >= 0x4e00) {
      repl = KANJI_CODE_MAP.get(c)
    }
    if (repl !== undefined) {
      if (i > last) out += text.slice(last, i)
      out += repl
      last = i + 1
    }
  }
  if (last === 0) return text
  return last < len ? out + text.slice(last) : out
}

export function tokenizeQuery(raw: string): string[] {
  const normalized = normalizeSearchText(raw).trim()
  if (!normalized) return []
  return [...new Set(normalized.split(/\s+/).filter(Boolean))]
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
  const entryText = new Map<number, string>(), groupMetaText = new Map<string, string>()
  if (!data) return { entryText, groupMetaText }
  for (const g of [...data.birthdayGroups, ...data.otherGroups]) {
    const eventAlias = EVENT_KEY_ALIASES.find(([needle]) => g.key.includes(needle))?.[1] ?? ''
    groupMetaText.set(g.key, normalizeSearchText([
      g.title, g.key, g.year ? String(g.year) : '',
      g.isBirthday ? '生日 纪念 誕生日 記念日 birthday anniversary' : '日常 季节 主界面 home season',
      eventAlias, CHARACTER_ALIASES[g.targetCharacterId] ?? '',
    ].filter(Boolean).join(' ')))
    for (const e of g.entries) {
      entryText.set(e.id, normalizeSearchText([
        e.speakerLabel, e.characterName, e.serif.replace(/\r?\n/g, ''), e.voice, String(e.id),
        e.motion, e.expression, e.assetbundleName, e.unit, e.unitLabel,
        CHARACTER_ALIASES[e.characterId] ?? '', UNIT_ALIASES[e.unit] ?? '',
      ].filter(Boolean).join(' ')))
    }
  }
  return { entryText, groupMetaText }
}

export function extractCharacterOptions(data?: CatalogData): CharacterOption[] {
  const map = new Map<number, string>()
  for (const g of data ? [...data.birthdayGroups, ...data.otherGroups] : []) {
    for (const e of g.entries) {
      if (e.characterId >= 1 && e.characterId <= 26 && e.characterName && !map.has(e.characterId)) {
        map.set(e.characterId, e.characterName)
      }
    }
  }
  for (let id = 1; id <= 26; id++) if (!map.has(id) && FALLBACK_CHARACTER_NAMES[id]) map.set(id, FALLBACK_CHARACTER_NAMES[id])
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([id, label]) => ({ id, label }))
}

export const entryMatchesFilters = (e: VoiceEntry, f: SearchFilters) =>
  (f.characterId === null || e.characterId === f.characterId) && (f.unit === null || e.unit === f.unit)

const getGroupText = (idx: CatalogSearchIndex, g: VoiceGroup) =>
  idx.groupMetaText.get(g.key) ?? normalizeSearchText(g.title)

const getEntryText = (idx: CatalogSearchIndex, e: VoiceEntry) =>
  idx.entryText.get(e.id) ?? normalizeSearchText(`${e.speakerLabel} ${e.serif.replace(/\r?\n/g, '')} ${e.voice} ${e.id}`)

export function entryMatchesCombined(idx: CatalogSearchIndex, g: VoiceGroup, e: VoiceEntry, tokens: string[], f: SearchFilters) {
  if (!entryMatchesFilters(e, f)) return false
  if (!tokens.length) return true
  const gText = getGroupText(idx, g), eText = getEntryText(idx, e)
  return tokens.every(t => eText.includes(t) || gText.includes(t))
}

export function entryMatchesInGroup(idx: CatalogSearchIndex, g: VoiceGroup, e: VoiceEntry, tokens: string[]) {
  if (!tokens.length) return false
  const eText = getEntryText(idx, e)
  if (tokens.every(t => eText.includes(t))) return true
  const gText = getGroupText(idx, g)
  return tokens.every(t => eText.includes(t) || gText.includes(t)) && tokens.some(t => eText.includes(t))
}

export function groupMatches(idx: CatalogSearchIndex, g: VoiceGroup, tokens: string[], f: SearchFilters) {
  if (!tokens.length && f.characterId === null && f.unit === null) return true
  if (g.entries.some(e => entryMatchesCombined(idx, g, e, tokens, f))) return true
  if (f.unit === null && (f.characterId === null || g.targetCharacterId === f.characterId)) {
    if (!tokens.length && f.characterId === g.targetCharacterId) return true
    const gText = getGroupText(idx, g)
    if (tokens.length > 0 && tokens.every(t => gText.includes(t))) return true
  }
  return false
}

export function countGroupEntryMatches(idx: CatalogSearchIndex, g: VoiceGroup, tokens: string[], f: SearchFilters) {
  if (!tokens.length) return 0
  const hasFilters = f.characterId !== null || f.unit !== null
  let count = 0
  for (const e of g.entries) {
    if (hasFilters ? entryMatchesCombined(idx, g, e, tokens, f) : entryMatchesInGroup(idx, g, e, tokens)) count++
  }
  return count
}

export function searchFlatEntries(
  idx: CatalogSearchIndex, groups: VoiceGroup[], tab: 'birthdayGroups' | 'otherGroups',
  tokens: string[], f: SearchFilters,
): FlatEntryHit[] {
  const hits: FlatEntryHit[] = []
  for (const group of groups) for (const entry of group.entries) {
    if (entryMatchesCombined(idx, group, entry, tokens, f)) hits.push({ group, entry, tab })
  }
  return hits
}

export function highlightSegments(text: string, tokens: string[]): HighlightSegment[] {
  if (!text || !tokens.length) return text ? [{ text, hit: false }] : []
  const normChars: string[] = [], offsets: [number, number][] = []
  let idx = 0
  for (const ch of text) {
    const end = idx + ch.length, norm = normalizeSearchChar(ch)
    normChars.push(norm)
    for (let i = 0; i < norm.length; i++) offsets.push([idx, end])
    idx = end
  }
  const normStr = normChars.join(''), spans: [number, number][] = []
  for (const raw of tokens) {
    const token = raw.trim()
    if (!token) continue
    for (let pos = 0; pos <= normStr.length - token.length; ) {
      const found = normStr.indexOf(token, pos)
      if (found === -1) break
      spans.push([offsets[found][0], offsets[found + token.length - 1][1]])
      pos = found + token.length
    }
  }
  if (!spans.length) return [{ text, hit: false }]
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: [number, number][] = [spans[0]]
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1], curr = spans[i]
    if (curr[0] <= prev[1]) prev[1] = Math.max(prev[1], curr[1])
    else merged.push(curr)
  }
  const out: HighlightSegment[] = []
  let cursor = 0
  for (const [s, e] of merged) {
    if (s > cursor) out.push({ text: text.slice(cursor, s), hit: false })
    out.push({ text: text.slice(s, e), hit: true })
    cursor = e
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), hit: false })
  return out
}
