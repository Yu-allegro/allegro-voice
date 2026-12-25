use crate::{atomic, num, text};
use anyhow::{ensure, Result};
use regex::Regex;
use serde_json::{json, Value as V};
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
    path::Path,
};

const COLORS: [&str; 27] = [
    "33AAEE", "33AAEE", "FFDD44", "EE6666", "BBDD22", "FFCCAA", "99CCFF", "FFAACC", "99EEDD",
    "FF6699", "00BBDD", "FF7722", "0077DD", "FFBB00", "FF66BB", "33DD99", "BB88EE", "BB6688",
    "8888CC", "CCAA88", "DDAACC", "33CCBB", "FFCC11", "FFEE11", "FFBBCC", "DD4444", "3366CC",
];
const DEFAULTS:&str="_ 01ichika 02saki 03honami 04shiho 05minori 06haruka 07airi 08shizuku 09kohane 10an 11akito 12touya 13tsukasa 14emu 15nene 16rui 17kanade 18mafuyu 19ena 20mizuki 21miku 22rin 23len 24luka 25meiko 26kaito";
// 2023-09-30 00:00:00 JST (3rd anniversary grade advancement)
const NEXT_GRADE_AT_MS: u64 = 1_695_999_600_000;
fn color(id: u64) -> String { format!("#{}", COLORS.get(id as usize).unwrap_or(&COLORS[0])) }
fn default_slug(id: u64) -> String {
    DEFAULTS.split_whitespace().nth(id as usize).map(str::to_owned).unwrap_or_else(|| format!("{id:02}char"))
}
fn row_is_next_grade(ch: &V) -> bool { ch["isNextGrade"] == true || text(ch, "assetName").trim().starts_with("v2_") }
fn is_story_only_model(asset: &str) -> bool { asset.ends_with("_back") || asset.contains("_still_") }
const UNITS: [(&str, &str, &str); 6] = [
    ("light_sound", "Leo/need", "band"),
    ("idol", "MORE MORE JUMP!", "idol"),
    ("street", "Vivid BAD SQUAD", "street"),
    ("theme_park", "ワンダーランズ×ショウタイム", "wonder"),
    ("school_refusal", "25時、ナイトコードで。", "night"),
    ("piapro", "VIRTUAL SINGER", "normal"),
];
fn infer_vs_unit(asset: &str, ch_unit: &str) -> &'static str {
    UNITS.iter().find(|(_, _, tok)| {
        let needle = format!("_{tok}");
        asset.ends_with(&needle) || asset.contains(&format!("{needle}_"))
    }).or_else(|| UNITS.iter().find(|(u, _, _)| *u == ch_unit)).map_or("piapro", |(u, _, _)| *u)
}
fn extract_april_year(asset: &str) -> Option<u64> {
    let rest = asset.split_once("april")?.1;
    rest.get(..4).filter(|s| s.bytes().all(|b| b.is_ascii_digit())).and_then(|s| s.parse().ok())
        .or_else(|| rest.starts_with("001").then_some(2022))
}
fn group_label_zh(raw: &str) -> &str {
    match raw { "制服" => "制服", "私服" => "私服", "ユニット衣装" => "团服", "エイプリルフール" => "愚人节", other => other }
}
fn format_costume_label(cid: u64, ch_unit: &str, is_v2: bool, group_id: u64, asset: &str, groups: &HashMap<u64, &str>) -> String {
    let era = if is_v2 { "升学后" } else { "升学前" };
    if asset.contains("child") { return format!("童年（{era}）"); }
    if asset.contains("clb") { return format!("联动服装（{era}）"); }
    if group_id == 4 || asset.contains("april") {
        let mut label = extract_april_year(asset).map_or_else(|| "愚人节".to_owned(), |y| format!("{y} 愚人节"));
        if asset.contains("_school") { label.push_str(" · 校服"); }
        if cid >= 21 {
            let u = infer_vs_unit(asset, ch_unit);
            if u != "piapro" { label.push_str(" · "); label.push_str(unit_info(u).0); }
        }
        return label;
    }
    let base = match group_id {
        1 if cid >= 21 => "原版服装".to_owned(),
        1 if cid == 17 => "常服".to_owned(),
        1 => "制服".to_owned(),
        2 => "私服".to_owned(),
        3 if cid >= 21 => match infer_vs_unit(asset, ch_unit) {
            "piapro" => "原版服装".to_owned(),
            u => format!("{} 团服", unit_info(u).0),
        },
        3 => "团服".to_owned(),
        _ => groups.get(&group_id).map(|s| group_label_zh(s.trim())).filter(|s| !s.is_empty()).unwrap_or("服装").to_owned(),
    };
    format!("{base}（{era}）")
}
fn is_next_grade(r: &V, archive_grade: &HashMap<u64, bool>) -> bool {
    archive_grade.get(&num(r, "id")).copied().unwrap_or_else(|| {
        let published = num(r, "publishedAt");
        published == 0 || published >= NEXT_GRADE_AT_MS
    })
}
fn april_year(r: &V) -> Option<u64> {
    (num(r, "specialSeasonId") != 0).then(|| match jst_ymd(num(r, "publishedAt")) { Some((yr, 4, 1)) => Some(yr), _ => None }).flatten()
}
fn unit_info(unit: &str) -> (&'static str, &'static str) {
    UNITS.iter().find(|(u, _, _)| *u == unit).map_or(("", "normal"), |(_, label, tok)| (*label, *tok))
}
fn rows<'a>(master: &'a V, key: &str) -> &'a [V] { master[key].as_array().map(Vec::as_slice).unwrap_or_default() }
fn character2d_map(master: &V) -> HashMap<u64, &V> {
    rows(master, "character2ds").iter().filter(|c| c["characterType"] == "game_character").map(|c| (num(c, "id"), c)).collect()
}
fn sort_speakers(bucket: &mut [&V]) {
    bucket.sort_by(|a, b| (num(a, "characterId"), text(a, "unit"), num(a, "id")).cmp(&(num(b, "characterId"), text(b, "unit"), num(b, "id"))));
}
fn costumes(master: &V, chars: &HashMap<u64, &V>, exists: &impl Fn(&str) -> bool) -> V {
    let groups: HashMap<_, _> = rows(master, "costume2dGroups").iter().map(|g| (num(g, "id"), text(g, "name"))).collect();
    let mut sorted = vec![];
    for item in rows(master, "costume2ds") {
        let c2d_id = num(item, "character2dId");
        let Some(ch) = chars.get(&c2d_id) else { continue; };
        let (cid, asset) = (num(ch, "characterId"), text(item, "live2dAssetbundleName").trim());
        let bundle = format!("live2d/model/{asset}");
        if cid == 0 || asset.is_empty() || is_story_only_model(asset) || !exists(&bundle) { continue; }
        let (ch_unit, group_id, is_v2) = (text(ch, "unit"), num(item, "costume2dGroupId"), row_is_next_grade(ch));
        let label = format_costume_label(cid, ch_unit, is_v2, group_id, asset, &groups);
        let is_special = group_id == 4 || ["sub_", "clb", "april", "child"].iter().any(|s| asset.contains(s));
        let unit = if cid >= 21 { infer_vs_unit(asset, ch_unit) } else { ch_unit };
        sorted.push(((is_special, !is_v2, group_id, c2d_id, num(item, "seq"), num(item, "id")), cid, bundle, asset.to_owned(), label, unit.to_owned(), item["id"].clone()));
    }
    sorted.sort_by_key(|x| x.0);
    let mut seen = HashSet::new();
    let mut out: HashMap<u64, Vec<V>> = HashMap::new();
    for (_, cid, bundle, asset, label, unit, id) in sorted {
        if seen.insert((cid, bundle.clone())) {
            out.entry(cid).or_default().push(json!({"id": id, "bundleName": bundle, "assetName": asset, "label": label, "unit": unit}));
        }
    }
    for items in out.values_mut() {
        let mut counts: HashMap<String, usize> = HashMap::new();
        for item in items.iter() { *counts.entry(text(item, "label").to_owned()).or_default() += 1; }
        let mut next_idx: HashMap<String, usize> = HashMap::new();
        for item in items.iter_mut() {
            let label = text(item, "label").to_owned();
            if counts.get(&label).copied().unwrap_or(0) > 1 {
                let idx = next_idx.entry(label.clone()).or_insert(0);
                *idx += 1;
                item["label"] = json!(format!("{label} {idx}"));
            }
        }
    }
    json!(out)
}
fn bundles<'a>(
    master: &'a V, chars: &HashMap<u64, &'a V>, id: u64, unit: &str,
    is_v2: bool, april_yr: Option<u64>, exists: &impl Fn(&str) -> bool,
) -> (String, Vec<String>) {
    type ScoreFn<'b> = dyn Fn(&V, &V, &str) -> Option<(u64, u64, u64)> + 'b;
    let pick_costume = |pred: &ScoreFn| {
        rows(master, "costume2ds").iter().filter_map(|item| {
            let ch = chars.get(&num(item, "character2dId"))?;
            if num(ch, "characterId") != id || (!unit.is_empty() && text(ch, "unit") != unit) { return None; }
            let asset = text(item, "live2dAssetbundleName").trim();
            if asset.is_empty() || is_story_only_model(asset) { return None; }
            let key = pred(item, ch, asset)?;
            exists(&format!("live2d/model/{asset}")).then(|| (key, (asset.to_owned(), text(ch, "assetName").trim())))
        }).min_by_key(|(k, _)| *k).map(|(_, hit)| hit)
    };
    let mut picked = april_yr.and_then(|yr| {
        let yr_tag = format!("april{yr}");
        pick_costume(&|item, ch, asset| {
            (asset.contains(&yr_tag) || (yr == 2022 && asset.contains("april001"))).then_some((
                u64::from(num(item, "costume2dGroupId") != 4),
                u64::from(row_is_next_grade(ch) != is_v2),
                num(item, "id"),
            ))
        })
    });
    if picked.is_none() {
        let target_group = if id >= 21 && (is_v2 || (!unit.is_empty() && unit != "piapro")) { 3 } else { 1 };
        picked = pick_costume(&|item, ch, asset| {
            (num(item, "costume2dGroupId") == target_group && row_is_next_grade(ch) == is_v2
                && !["sub_", "clb", "april"].iter().any(|s| asset.contains(s)))
                .then_some((num(item, "character2dId"), num(item, "id"), 0))
        });
    }
    let fallback_slug = default_slug(id);
    let is_special = |s: &str| ["sub_", "v2_sub_", "clb", "v2_clb"].iter().any(|p| s.starts_with(p));
    let (selected_asset, base_slug) = if let Some((asset, ch_asset)) = picked {
        let raw = if !ch_asset.is_empty() && !is_special(ch_asset) { ch_asset } else { &fallback_slug };
        (asset, raw.strip_prefix("v2_").unwrap_or(raw).to_owned())
    } else {
        let mut asset = fallback_slug.clone();
        let mut best = None;
        for row in rows(master, "character2ds") {
            let name = text(row, "assetName").trim();
            if num(row, "characterId") != id || row["characterType"] != "game_character" || name.is_empty() { continue; }
            let score = (!is_special(name), row_is_next_grade(row) == is_v2, text(row, "unit") == unit);
            if Some(score) > best { asset = name.to_owned(); best = Some(score); }
        }
        let base = asset.strip_prefix("v2_").unwrap_or(&asset).to_owned();
        let mut choices = vec![];
        if id >= 21 {
            let suffix = unit_info(unit).1;
            let (first, second) = if is_v2 { (&asset, &base) } else { (&base, &asset) };
            choices.push(format!("{first}_{suffix}"));
            if first != second && (!is_v2 || suffix != "normal") { choices.push(format!("{second}_{suffix}")); }
        } else if is_v2 {
            choices.extend([format!("{asset}_school01"), format!("{asset}_casual")]);
        } else {
            choices.extend([format!("{base}_normal"), format!("{base}_cloth001")]);
        }
        choices.extend([format!("{asset}_normal"), format!("{asset}_unit")]);
        let selected = choices.iter().find(|a| exists(&format!("live2d/model/{a}"))).cloned().unwrap_or_else(|| choices[0].clone());
        (selected, base)
    };
    let (first, second) = (format!("live2d/motion/{base_slug}_motion_base"), format!("live2d/motion/v2_{base_slug}_motion_base"));
    let mut motion = if selected_asset.starts_with("v2_") { vec![second, first] } else { vec![first, second] };
    if motion.iter().any(|s| exists(s)) { motion.retain(|s| exists(s)); }
    (format!("live2d/model/{selected_asset}"), motion)
}
fn jst_ymd(ms: u64) -> Option<(u64, u32, u32)> {
    if ms == 0 { return None; }
    let z = ((ms / 1000) as i64 + 9 * 3600).div_euclid(86_400) + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097) as u64);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = ((doy - (153 * mp + 2) / 5 + 1) as u32, (if mp < 10 { mp + 3 } else { mp - 9 }) as u32);
    let year = yoe as i64 + era * 400 + i64::from(m <= 2);
    (year > 0).then_some((year as u64, m, d))
}
const HOLIDAYS: [(&str, &str, &str, &str); 10] = [
    ("006", "april_fool", "愚人节", "#9B7BF2"), ("001", "new_year", "元旦", "#E85D75"),
    ("002", "setsubun", "节分", "#E07A5F"), ("003", "valentine", "情人节", "#F06292"),
    ("004", "hinamatsuri", "女儿节", "#F28FB0"), ("005", "white_day", "白色情人节", "#64B5F6"),
    ("010", "tanabata", "七夕", "#5C8AE6"), ("007", "halloween", "万圣节", "#E68A3E"),
    ("008", "christmas", "圣诞节", "#4FA8E8"), ("009", "year_end", "年末", "#7E8CE0"),
];
fn holiday_meta(ymd: Option<(u64, u32, u32)>, code: &str, is_old: bool) -> (&'static str, &'static str, &'static str) {
    let idx = match ymd {
        Some((_, 4, 1)) => Some(0), Some((_, 1, 1..=3)) => Some(1), Some((_, 2, 2..=6)) => Some(2),
        Some((_, 2, 14)) => Some(3), Some((_, 3, 3)) => Some(4), Some((_, 3, 14)) => Some(5),
        Some((_, 7, 7)) => Some(6), Some((_, 10, 31)) => Some(7), Some((_, 12, 25)) => Some(8),
        Some((_, 12, 30..=31)) => Some(9), _ => None,
    }.or_else(|| match (code, is_old) {
        ("006", true) if matches!(ymd, Some((_, 4, _))) => Some(0),
        ("006", false) => Some(6),
        (c, _) => HOLIDAYS.iter().position(|h| h.0 == c && h.0 != "006"),
    });
    idx.map_or(("", "节日限定", "#7E8CE0"), |i| (HOLIDAYS[i].1, HOLIDAYS[i].2, HOLIDAYS[i].3))
}

fn classify_other_window(start: u64, bucket: &[&V], holiday_add_re: &Regex, holiday_old_re: &Regex, season_re: &Regex) -> Option<(String, String, u64, &'static str)> {
    let ymd = jst_ymd(start);
    let y = ymd.map(|d| d.0).unwrap_or(0);
    let max_ss = bucket.iter().map(|r| num(r, "specialSeasonId")).max().unwrap_or(0);
    if max_ss > 0 {
        return Some(match ymd {
            Some((yr, 4, 1)) => (format!("holiday_{yr}_april_fool"), format!("{yr} 愚人节"), yr, "#9B7BF2"),
            _ => (format!("special_season_{max_ss}"), if y > 0 { format!("{y} 特殊季节活动") } else { format!("特殊季节活动 #{max_ss}") }, y, "#9B7BF2"),
        });
    }
    let with_year = |prefix: &str, slug: &str, label: &str, yr: u64, accent: &'static str| {
        if yr > 0 { (format!("{prefix}_{yr}_{slug}"), format!("{yr} {label}"), yr, accent) }
        else { (format!("{prefix}_{slug}"), label.to_owned(), yr, accent) }
    };
    let holiday_hit = bucket.iter().find_map(|r| holiday_add_re.captures(text(r, "voice")).map(|m| {
        (m[1].to_owned(), m.get(2).and_then(|s| s.as_str().parse().ok()).unwrap_or(y), false)
    })).or_else(|| bucket.iter().find_map(|r| holiday_old_re.captures(text(r, "voice")).map(|m| (m[1].to_owned(), y, true))));
    if let Some((code, yr, is_old)) = holiday_hit {
        let (slug, label, accent) = holiday_meta(ymd, &code, is_old);
        let slug = if slug.is_empty() { format!("code_{code}") } else { slug.to_owned() };
        return Some(with_year("holiday", &slug, label, yr, accent));
    }
    if let Some(m) = bucket.iter().find_map(|r| season_re.captures(text(r, "voice"))) {
        let (label, accent) = match &m[1] {
            "spring" => ("春季", "#F28FB0"), "summer" => ("夏季", "#2BB8C8"),
            "autumn" => ("秋季", "#E68A3E"), _ => ("冬季", "#4FA8E8"),
        };
        return Some(with_year("season", &m[1], label, y, accent));
    }
    bucket.iter().any(|r| text(r, "voice").starts_with("system_3rdaniv_")).then(|| with_year("special", "3rdaniv", "三周年纪念", y, "#F2A93B"))
}

type Occasion = (String, u64, u64);
fn occasion_groups<'a>(bucket: Vec<&'a V>, pattern: &Regex) -> Vec<(Occasion, Vec<&'a V>)> {
    let start = num(bucket[0], "publishedAt");
    if start == 1_608_994_800_000 {
        return [(22, 614..=619), (23, 620..=625)].into_iter().filter_map(|(target, ids)| {
            let lines: Vec<_> = bucket.iter().copied().filter(|r| ids.contains(&num(r, "id"))).collect();
            (!lines.is_empty()).then(|| (("anniversary".into(), target, 2020), lines))
        }).collect();
    }
    let mut markers = Vec::new();
    for (index, row) in bucket.iter().enumerate() {
        let Some(m) = pattern.captures(text(row, "voice")) else { continue; };
        let id = m[2].parse::<u64>().unwrap();
        let year = match m.get(3) {
            None if start == 1_640_530_800_000 && matches!(id, 22 | 23) && &m[1] == "anniversary" => 2021,
            None => continue,
            Some(s) => s.as_str().parse::<u64>().unwrap(),
        };
        let key = (m[1].to_owned(), id, year);
        if markers.last().is_none_or(|(_, last)| last != &key) { markers.push((index, key)); }
    }
    match markers.as_slice() {
        [(_, key)] => vec![(key.clone(), bucket)],
        [(_, a), (split, b)] if a.0 == "anniversary" && b.0 == "anniversary" && a.2 == b.2 && matches!((a.1, b.1), (22, 23) | (23, 22)) => {
            let mut first = bucket;
            let second = first.split_off(*split);
            vec![(a.clone(), first), (b.clone(), second)]
        }
        _ => vec![],
    }
}

pub fn build(master: &V, exists: impl Fn(&str) -> bool) -> V {
    let people: HashMap<_, _> = rows(master, "gameCharacters").iter().map(|c| (num(c, "id"), c)).collect();
    let name = |id: u64, short: bool| {
        let ch = people.get(&id).copied().unwrap_or(&V::Null);
        let (a, b) = (text(ch, "firstName").trim(), text(ch, "givenName").trim());
        if short && !b.is_empty() { b.into() } else if a.is_empty() && b.is_empty() { format!("角色 {id}") } else { format!("{a} {b}").trim().to_owned() }
    };
    let archive_grade: HashMap<u64, bool> = rows(master, "characterArchiveVoices").iter()
        .filter(|r| r["characterArchiveVoiceType"] == "comment_live_top")
        .filter_map(|r| { let (ext, flag) = (num(r, "externalId"), r["isNextGrade"].as_bool()?); (ext > 0).then_some((ext, flag)) })
        .collect();
    let chars = character2d_map(master);
    let mut plans = HashMap::new();
    let mut entries = rows(master, "systemLive2ds").iter().collect::<Vec<_>>();
    entries.sort_by_key(|e| num(e, "id"));
    let mut windows: std::collections::BTreeMap<(u64, u64), Vec<&V>> = std::collections::BTreeMap::new();
    for &r in &entries { windows.entry((num(r, "publishedAt"), num(r, "closedAt"))).or_default().push(r) }
    let mut entry = |r: &&V| {
        let (cid, unit, full) = (num(r, "characterId"), text(r, "unit").trim(), name(num(r, "characterId"), false));
        let label = if people.get(&cid).is_some_and(|c| c["supportUnitType"] == "full") { unit_info(unit).0 } else { "" };
        let speaker = if label.is_empty() { full.clone() } else { format!("{full} ({label})") };
        let (is_v2, april_yr) = (is_next_grade(r, &archive_grade), april_year(r));
        let (model, motion) = plans.entry((cid, unit.to_owned(), is_v2, april_yr)).or_insert_with(|| bundles(master, &chars, cid, unit, is_v2, april_yr, &exists));
        let ab = text(r, "assetbundleName");
        json!({"id":r["id"],"characterId":cid,"characterName":full,"unit":unit,"unitLabel":label,"speakerLabel":speaker,"accentColor":color(cid),"serif":text(r,"serif"),"voice":text(r,"voice"),"motion":text(r,"motion"),"expression":text(r,"expression"),"assetbundleName":ab,"publishedAt":num(r,"publishedAt"),"closedAt":num(r,"closedAt"),"specialSeasonId":num(r,"specialSeasonId"),"modelBundleName":model,"motionBundleName":motion[0],"motionBundleFallbacks":motion[1..],"voiceBundleName":format!("sound/system_live2d/voice/{ab}")})
    };
    let pattern = Regex::new(r"^system_(birthday|anniversary)_([0-9]{3})_?add([0-9]{4})?_[0-9]{3}(?:_.*)?$").unwrap();
    let holiday_add_re = Regex::new(r"^system_holiday_([0-9]{3})_add([0-9]{4})?_[0-9]{3}").unwrap();
    let holiday_old_re = Regex::new(r"^system_holiday_[0-9]{3}_([0-9]{3})(?:_[0-9]{3})?$").unwrap();
    let season_re = Regex::new(r"^system_(spring|summer|autumn|winter)_").unwrap();
    let mut birthday_map: std::collections::BTreeMap<String, (String, u64, u64, String, Vec<&V>)> = std::collections::BTreeMap::new();
    let mut used = HashSet::new();
    for ((kind, id, year), bucket) in windows.into_values().flat_map(|rows| occasion_groups(rows, &pattern)) {
        let suffix = if kind == "anniversary" { "記念日" } else { "誕生日" };
        let key = format!("{kind}_{year}_{id:03}");
        used.extend(bucket.iter().map(|e| num(e, "id")));
        birthday_map
            .entry(key)
            .or_insert_with(|| (format!("{} {year} {suffix}", name(id, true)), year, id, color(id), Vec::new()))
            .4
            .extend(bucket);
    }
    let mut birthday = vec![];
    for (key, (title, year, id, accent, mut bucket)) in birthday_map {
        sort_speakers(&mut bucket);
        let start = bucket.iter().map(|r| num(r, "publishedAt")).filter(|&ts| ts > 0).min().unwrap_or(0);
        let end = bucket.iter().map(|r| num(r, "closedAt")).max().unwrap_or(0);
        birthday.push(json!({"key":key,"title":title,"year":year,"targetCharacterId":id,"accentColor":accent,"isBirthday":true,"publishedAt":start,"closedAt":end,"entries":bucket.iter().map(&mut entry).collect::<Vec<_>>()}));
    }
    birthday.sort_by_key(|g| (Reverse(num(g, "publishedAt")), num(&g["entries"][0], "id")));
    let mut rem_windows: std::collections::BTreeMap<(u64, u64), Vec<&V>> = std::collections::BTreeMap::new();
    for r in entries { if !used.contains(&num(r, "id")) { rem_windows.entry((num(r, "publishedAt"), num(r, "closedAt"))).or_default().push(r); } }
    let mut event_groups: std::collections::BTreeMap<String, (String, u64, &'static str, Vec<&V>)> = std::collections::BTreeMap::new();
    let mut home_by_char: std::collections::BTreeMap<u64, Vec<&V>> = std::collections::BTreeMap::new();
    for ((start, _), bucket) in rem_windows {
        if let Some((key, title, year, accent)) = classify_other_window(start, &bucket, &holiday_add_re, &holiday_old_re, &season_re) {
            event_groups.entry(key).or_insert_with(|| (title, year, accent, Vec::new())).3.extend(bucket);
        } else {
            for r in bucket { home_by_char.entry(num(r, "characterId")).or_default().push(r); }
        }
    }
    let mut other = vec![];
    for (key, (title, year, accent, mut bucket)) in event_groups {
        sort_speakers(&mut bucket);
        let (start, end, first) = (bucket.iter().map(|r| num(r, "publishedAt")).filter(|&ts| ts > 0).min().unwrap_or(0), bucket.iter().map(|r| num(r, "closedAt")).max().unwrap_or(0), num(bucket[0], "id"));
        other.push(((false, Reverse(start), 0u64, first), json!({"key":key,"title":title,"year":year,"targetCharacterId":0,"accentColor":accent,"isBirthday":false,"publishedAt":start,"closedAt":end,"entries":bucket.iter().map(&mut entry).collect::<Vec<_>>()})));
    }
    for (id, mut bucket) in home_by_char {
        bucket.sort_by_key(|r| (Reverse(num(r, "publishedAt")), num(r, "id")));
        let (first, start, end) = (num(bucket[0], "id"), num(bucket[0], "publishedAt"), bucket.iter().map(|r| num(r, "closedAt")).max().unwrap_or(0));
        other.push(((true, Reverse(0u64), id, first), json!({"key":format!("home_0_{id:03}"),"title":format!("{} · 日常主界面",name(id,false)),"year":0,"targetCharacterId":id,"accentColor":color(id),"isBirthday":false,"publishedAt":start,"closedAt":end,"entries":bucket.iter().map(&mut entry).collect::<Vec<_>>()})));
    }
    other.sort_by_key(|v| v.0);
    json!({"birthdayGroups":birthday,"otherGroups":other.into_iter().map(|v|v.1).collect::<Vec<_>>(),"costumesByChar":costumes(master,&chars,&exists)})
}

pub fn export_text(group: &V, out: &Path) -> Result<V> {
    let key = text(group, "key");
    ensure!(!key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'), "分组无效");
    let items = rows(group, "entries");
    let mut lines = vec![format!("# {} ({} 条)", text(group, "title"), items.len()), String::new()];
    let mut voices = vec![];
    for e in items {
        lines.extend([format!("[{}] ({})", text(e, "speakerLabel"), text(e, "voice")), text(e, "serif").replace("\r\n", "\n"), String::new()]);
        voices.push(json!({"systemLive2dId":e["id"],"characterId":e["characterId"],"characterName":e["characterName"],"unit":e["unit"],"unitLabel":e["unitLabel"],"text":e["serif"],"assetbundleName":e["assetbundleName"],"cue":e["voice"],"motion":e["motion"],"expression":e["expression"],"modelBundle":e["modelBundleName"],"motionBundle":e["motionBundleName"],"voiceBundle":e["voiceBundleName"]}))
    }
    let (txt, data) = (out.join(format!("{key}.txt")), out.join(format!("{key}.json")));
    atomic(&txt, lines.join("\n").as_bytes())?;
    atomic(&data, &serde_json::to_vec_pretty(&json!({"key":key,"title":group["title"],"count":voices.len(),"voices":voices}))?)?;
    Ok(json!({"txtPath":txt,"jsonPath":data}))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn c2d(id: u64, cid: u64, v2: bool, unit: &str, asset: &str) -> V {
        json!({"id":id,"characterType":"game_character","characterId":cid,"isNextGrade":v2,"unit":unit,"assetName":asset})
    }
    fn cos(id: u64, gid: u64, c2d_id: u64, asset: &str) -> V {
        json!({"id":id,"costume2dGroupId":gid,"character2dId":c2d_id,"live2dAssetbundleName":asset})
    }
    #[test]
    fn kagamine_anniversaries_keep_each_singers_block() {
        let master = json!({"systemLive2ds":[
            {"id":614,"publishedAt":1608994800000u64,"characterId":22,"voice":"partvoice_20_022"},
            {"id":619,"publishedAt":1608994800000u64,"characterId":26,"voice":"partvoice_30_026"},
            {"id":620,"publishedAt":1608994800000u64,"characterId":23,"voice":"partvoice_20_023"},
            {"id":625,"publishedAt":1608994800000u64,"characterId":26,"voice":"partvoice_07_026"},
            {"id":1333,"publishedAt":1640530800000u64,"characterId":1,"voice":"system_anniversary_022_add_001"},
            {"id":1355,"publishedAt":1640530800000u64,"characterId":23,"voice":"partvoice_07_023"},
            {"id":1364,"publishedAt":1640530800000u64,"characterId":1,"voice":"system_anniversary_023_add_001"},
            {"id":1380,"publishedAt":1640530800000u64,"characterId":21,"voice":"partvoice_20_021_piapro"},
            {"id":5002,"publishedAt":100,"characterId":21,"voice":"partvoice_01_021_night"},
            {"id":4941,"publishedAt":100,"characterId":1,"voice":"system_anniversary_023_add2024_001"},
            {"id":4971,"publishedAt":100,"characterId":21,"voice":"partvoice_01_021_night"},
            {"id":4972,"publishedAt":100,"characterId":1,"voice":"system_anniversary_022_add2024_001"}
        ]});
        let cat = build(&master, |_| true);
        let groups = rows(&cat, "birthdayGroups");
        assert_eq!(groups.len(), 6);
        for (key, ids) in [
            ("anniversary_2020_022", [614, 619]), ("anniversary_2020_023", [620, 625]),
            ("anniversary_2021_022", [1333, 1355]), ("anniversary_2021_023", [1364, 1380]),
            ("anniversary_2024_022", [4972, 5002]), ("anniversary_2024_023", [4941, 4971]),
        ] {
            let group = groups.iter().find(|g| g["key"] == key).unwrap();
            assert_eq!(rows(group, "entries").iter().map(|e| num(e, "id")).collect::<Vec<_>>(), ids);
        }
        assert!(rows(&cat, "otherGroups").is_empty());
    }
    #[test]
    fn birthday_window_groups_related_lines_in_speaker_order() {
        let master = json!({"gameCharacters":[{"id":1,"givenName":"Test"}],"systemLive2ds":[
            {"id":2,"characterId":2,"voice":"system_birthday_001_add2026_001","publishedAt":50},
            {"id":3,"characterId":1,"publishedAt":50},
            {"id":1,"characterId":1,"publishedAt":20}
        ]});
        let cat = build(&master, |_| true);
        let group = &cat["birthdayGroups"][0];
        assert_eq!((group["key"].as_str(), group["entries"][0]["id"].as_u64(), group["entries"][1]["id"].as_u64(), cat["otherGroups"][0]["entries"][0]["id"].as_u64()), (Some("birthday_2026_001"), Some(3), Some(2), Some(1)));
    }
    #[test]
    fn virtual_singer_prefers_the_matching_unit_and_existing_motion() {
        let master = json!({"character2ds":[c2d(1, 21, true, "piapro", "v2_21miku")]});
        let chars = character2d_map(&master);
        let (model, motions) = bundles(&master, &chars, 21, "street", true, None, &|p| matches!(p, "live2d/model/21miku_street" | "live2d/model/v2_21miku_normal" | "live2d/motion/21miku_motion_base"));
        assert_eq!((model.as_str(), motions), ("live2d/model/21miku_street", vec!["live2d/motion/21miku_motion_base".to_owned()]));
    }
    #[test]
    fn grade_era_selects_matching_model_and_motion_generation() {
        let (pre, post) = (1_694_185_200_000u64, NEXT_GRADE_AT_MS);
        let master = json!({
            "character2ds": [
                c2d(1, 1, false, "light_sound", "01ichika"), c2d(278, 1, true, "light_sound", "v2_01ichika"),
                c2d(21, 21, false, "piapro", "21miku"), c2d(22, 21, false, "light_sound", "21miku"),
                c2d(298, 21, true, "piapro", "v2_21miku"), c2d(299, 21, true, "light_sound", "v2_21miku")
            ],
            "costume2ds": [
                cos(1, 1, 1, "01ichika_normal"), cos(367, 1, 278, "v2_01ichika_school01"),
                cos(21, 1, 21, "21miku_normal"), cos(84, 3, 22, "21miku_band"),
                cos(427, 3, 298, "v2_21miku_normal"), cos(428, 3, 299, "v2_21miku_band")
            ],
            "characterArchiveVoices": [
                {"id":100,"characterArchiveVoiceType":"comment_live_top","externalId":11,"isNextGrade":false},
                {"id":101,"characterArchiveVoiceType":"comment_live_top","externalId":12,"isNextGrade":true}
            ],
            "systemLive2ds": [
                {"id":11,"characterId":1,"unit":"light_sound","publishedAt":post,"voice":"partvoice_01_001"},
                {"id":12,"characterId":1,"unit":"light_sound","publishedAt":pre,"voice":"partvoice_02_001"},
                {"id":13,"characterId":21,"unit":"piapro","publishedAt":pre,"voice":"partvoice_01_021"},
                {"id":14,"characterId":21,"unit":"piapro","publishedAt":post,"voice":"partvoice_02_021"},
                {"id":15,"characterId":21,"unit":"light_sound","publishedAt":pre,"voice":"partvoice_01_021_band"},
                {"id":16,"characterId":21,"unit":"light_sound","publishedAt":post,"voice":"partvoice_02_021_band"}
            ]
        });
        let cat = build(&master, |_| true);
        let find = |id: u64| rows(&cat, "otherGroups").iter().flat_map(|g| rows(g, "entries")).find(|e| num(e, "id") == id).unwrap();
        assert_eq!(find(11)["modelBundleName"], "live2d/model/01ichika_normal");
        assert_eq!(find(11)["motionBundleName"], "live2d/motion/01ichika_motion_base");
        assert_eq!(find(12)["modelBundleName"], "live2d/model/v2_01ichika_school01");
        assert_eq!(find(12)["motionBundleName"], "live2d/motion/v2_01ichika_motion_base");
        assert_eq!(find(13)["modelBundleName"], "live2d/model/21miku_normal");
        assert_eq!(find(14)["modelBundleName"], "live2d/model/v2_21miku_normal");
        assert_eq!(find(15)["modelBundleName"], "live2d/model/21miku_band");
        assert_eq!(find(16)["modelBundleName"], "live2d/model/v2_21miku_band");
    }
    #[test]
    fn april_fools_uses_matching_year_model_and_falls_back_when_missing() {
        let (af_2026, non_april) = (1_774_969_201_000u64, 1_775_055_601_000u64);
        assert_eq!(april_year(&json!({"specialSeasonId":5,"publishedAt":af_2026})), Some(2026));
        assert_eq!(april_year(&json!({"specialSeasonId":5,"publishedAt":non_april})), None);
        assert_eq!(april_year(&json!({"specialSeasonId":0,"publishedAt":af_2026})), None);
        let master = json!({
            "character2ds": [c2d(278, 1, true, "light_sound", "v2_01ichika"), c2d(298, 21, true, "piapro", "v2_21miku")],
            "costume2ds": [cos(367, 1, 278, "v2_01ichika_school01"), cos(621, 4, 278, "v2_01ichika_april2026"), cos(427, 3, 298, "v2_21miku_normal")],
            "systemLive2ds": [
                {"id":1,"characterId":1,"unit":"light_sound","specialSeasonId":5,"publishedAt":af_2026,"closedAt":af_2026+1000,"voice":"system_holiday_001_006_009"},
                {"id":2,"characterId":21,"unit":"piapro","specialSeasonId":5,"publishedAt":af_2026,"closedAt":af_2026+1000,"voice":"system_holiday_021_006_009"}
            ]
        });
        let cat = build(&master, |_| true);
        let entries = rows(&rows(&cat, "otherGroups")[0], "entries");
        let (ichika, miku) = (entries.iter().find(|e| num(e, "id") == 1).unwrap(), entries.iter().find(|e| num(e, "id") == 2).unwrap());
        assert_eq!(ichika["modelBundleName"], "live2d/model/v2_01ichika_april2026");
        assert_eq!(ichika["motionBundleName"], "live2d/motion/v2_01ichika_motion_base");
        assert_eq!(miku["modelBundleName"], "live2d/model/v2_21miku_normal");
    }
    #[test]
    fn costumes_have_readable_unique_chinese_labels_and_filter_story_only_models() {
        let master = json!({
            "costume2dGroups": [{"id":1,"name":"制服"},{"id":2,"name":"私服"},{"id":3,"name":"ユニット衣装"},{"id":4,"name":"エイプリルフール"}],
            "character2ds": [
                c2d(1, 1, false, "light_sound", "01ichika"), c2d(278, 1, true, "light_sound", "v2_01ichika"),
                c2d(352, 1, true, "light_sound", "v2_sub_child10_ichika"), c2d(488, 1, true, "light_sound", "v2_sub_child_ichika"),
                c2d(17, 17, true, "school_refusal", "v2_17kanade"), c2d(20, 20, true, "school_refusal", "v2_20mizuki"),
                c2d(22, 22, false, "piapro", "22rin")
            ],
            "costume2ds": [
                cos(1, 1, 1, "01ichika_normal"), cos(367, 1, 278, "v2_01ichika_school01"), cos(387, 2, 278, "v2_01ichika_casual"),
                cos(407, 3, 278, "v2_01ichika_unit"), cos(481, 1, 352, "v2_sub_child10_ichika"), cos(677, 1, 488, "v2_sub_child_ichika"),
                cos(621, 4, 278, "v2_01ichika_april2026"), cos(17, 1, 17, "v2_17kanade_casual"), cos(20, 1, 20, "v2_20mizuki_school01"),
                cos(21, 1, 20, "v2_20mizuki_school_back"), cos(22, 1, 20, "v2_20mizuki_still_nig19"),
                cos(23, 3, 22, "22rin_idol"), cos(24, 3, 22, "clb01_22rin"), cos(25, 3, 22, "clb01_22rin02")
            ]
        });
        let chars = character2d_map(&master);
        let map = costumes(&master, &chars, &|_| true);
        let labels = |cid: &str| rows(&map, cid).iter().map(|c| text(c, "label").to_owned()).collect::<Vec<_>>();
        assert_eq!(labels("1"), vec!["制服（升学后）", "私服（升学后）", "团服（升学后）", "制服（升学前）", "童年（升学后） 1", "童年（升学后） 2", "2026 愚人节"]);
        assert_eq!(labels("17"), vec!["常服（升学后）"]);
        assert_eq!(labels("20"), vec!["制服（升学后）"]);
        assert_eq!(labels("22"), vec!["MORE MORE JUMP! 团服（升学前）", "联动服装（升学前） 1", "联动服装（升学前） 2"]);
    }
    #[test]
    fn holiday_and_april_fools_group_all_speakers_together() {
        let (xmas_pub, af_pub) = (1_798_124_400_000u64, 1_774_969_201_000u64);
        assert_eq!((jst_ymd(xmas_pub), jst_ymd(af_pub)), (Some((2026, 12, 25)), Some((2026, 4, 1))));
        let master = json!({"gameCharacters":[{"id":1,"firstName":"星乃","givenName":"一歌"}],"systemLive2ds":[
            {"id":1,"characterId":1,"voice":"partvoice_01_001","publishedAt":0,"closedAt":0},
            {"id":100,"characterId":21,"unit":"piapro","voice":"partvoice_20_021_piapro","publishedAt":xmas_pub,"closedAt":xmas_pub+1000},
            {"id":101,"characterId":1,"unit":"light_sound","voice":"system_holiday_008_add2026_001","publishedAt":xmas_pub,"closedAt":xmas_pub+1000},
            {"id":200,"characterId":1,"unit":"light_sound","voice":"system_holiday_001_006_009","specialSeasonId":5,"publishedAt":af_pub,"closedAt":af_pub+1000},
            {"id":201,"characterId":2,"unit":"light_sound","voice":"system_holiday_002_006_009","specialSeasonId":5,"publishedAt":af_pub,"closedAt":af_pub+1000}
        ]});
        let cat = build(&master, |_| true);
        let others = rows(&cat, "otherGroups");
        assert_eq!(others.len(), 3);
        assert_eq!((others[0]["key"].as_str(), others[0]["title"].as_str(), others[0]["targetCharacterId"].as_u64()), (Some("holiday_2026_christmas"), Some("2026 圣诞节"), Some(0)));
        assert_eq!(rows(&others[0], "entries").iter().map(|e| num(e, "characterId")).collect::<Vec<_>>(), vec![1, 21]);
        assert_eq!((others[1]["key"].as_str(), others[1]["title"].as_str(), rows(&others[1], "entries").len()), (Some("holiday_2026_april_fool"), Some("2026 愚人节"), 2));
        assert_eq!((others[2]["key"].as_str(), others[2]["targetCharacterId"].as_u64()), (Some("home_0_001"), Some(1)));
    }
    #[test]
    fn seasonal_subwindows_merge_by_year_and_season() {
        let (win_main, win_sub, win_end) = (1_732_946_400_000u64, 1_733_410_800_000u64, 1_740_722_400_000u64);
        let master = json!({"systemLive2ds":[
            {"id":1,"characterId":1,"voice":"system_winter_001_008","publishedAt":win_main,"closedAt":win_end},
            {"id":2,"characterId":20,"voice":"system_winter_020_008","publishedAt":win_sub,"closedAt":win_end}
        ]});
        let cat = build(&master, |_| true);
        let others = rows(&cat, "otherGroups");
        assert_eq!(others.len(), 1);
        assert_eq!((others[0]["key"].as_str(), others[0]["title"].as_str(), others[0]["publishedAt"].as_u64(), others[0]["closedAt"].as_u64(), rows(&others[0], "entries").len()), (Some("season_2024_winter"), Some("2024 冬季"), Some(win_main), Some(win_end), 2));
    }
    #[test]
    fn birthday_without_underscore_before_add_is_recognized_without_false_positive_on_legacy() {
        let master = json!({"gameCharacters":[{"id":3,"givenName":"穂波"}],"systemLive2ds":[
            {"id":1,"characterId":3,"voice":"system_birthday_003add2024_001","publishedAt":100,"closedAt":200},
            {"id":2,"characterId":17,"voice":"system_birthday_017_003","publishedAt":50,"closedAt":60}
        ]});
        let cat = build(&master, |_| true);
        assert_eq!((rows(&cat, "birthdayGroups").len(), rows(&cat, "birthdayGroups")[0]["key"].as_str()), (1, Some("birthday_2024_003")));
        assert_eq!((rows(&cat, "otherGroups").len(), rows(&cat, "otherGroups")[0]["key"].as_str()), (1, Some("home_0_017")));
    }
    #[test]
    fn all_generated_keys_pass_export_text_validation() {
        let master = json!({"systemLive2ds":[
            {"id":1,"characterId":1,"voice":"system_holiday_008_add2026_001","publishedAt":1_798_124_400_000u64},
            {"id":2,"characterId":1,"voice":"system_holiday_001_006_009","specialSeasonId":5,"publishedAt":1_774_969_201_000u64},
            {"id":3,"characterId":1,"voice":"system_winter_001_008","publishedAt":1_732_946_400_000u64},
            {"id":4,"characterId":1,"voice":"system_3rdaniv_001","publishedAt":1_696_000_000_000u64},
            {"id":5,"characterId":1,"voice":"partvoice_01_001","publishedAt":0}
        ]});
        for g in rows(&build(&master, |_| true), "otherGroups") {
            let key = text(g, "key");
            assert!(!key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'), "invalid key: {key}");
        }
    }
    #[test]
    fn catalog_build_is_deterministic_dedups_birthdays_and_handles_kagamine_prefix_partvoice() {
        // 1. Two specialSeasonId=5 windows across year boundary -> deterministic title/year across runs
        let cross_year = json!({"systemLive2ds":[
            {"id":10,"characterId":1,"voice":"system_special_001","specialSeasonId":5,"publishedAt":1_703_900_000_000u64,"closedAt":1_703_986_400_000u64},
            {"id":11,"characterId":2,"voice":"system_special_002","specialSeasonId":5,"publishedAt":1_704_159_200_000u64,"closedAt":1_704_245_600_000u64}
        ]});
        let baseline = build(&cross_year, |_| true);
        for _ in 0..25 {
            assert_eq!(build(&cross_year, |_| true), baseline, "catalog::build must be 100% deterministic");
        }
        // 2. Two windows producing the same (birthday, 1, 2026) key must merge (no duplicate keys!)
        let dup_bday = json!({"gameCharacters":[{"id":1,"givenName":"一歌"}],"systemLive2ds":[
            {"id":100,"characterId":2,"voice":"system_birthday_001_add2026_001","publishedAt":1000,"closedAt":2000},
            {"id":101,"characterId":3,"voice":"system_birthday_001_add2026_002","publishedAt":3000,"closedAt":4000}
        ]});
        let bcat = build(&dup_bday, |_| true);
        let bgroups = rows(&bcat, "birthdayGroups");
        assert_eq!(bgroups.len(), 1, "duplicate birthday keys must merge into one group");
        assert_eq!(rows(&bgroups[0], "entries").len(), 2);
        // 3. Kagamine anniversary window where index 0 is a partvoice_* row before system_anniversary_022/023
        let kag = json!({"systemLive2ds":[
            {"id":5001,"publishedAt":9000,"closedAt":9999,"characterId":22,"voice":"partvoice_01_022"},
            {"id":5002,"publishedAt":9000,"closedAt":9999,"characterId":1,"voice":"system_anniversary_022_add2025_001"},
            {"id":5003,"publishedAt":9000,"closedAt":9999,"characterId":1,"voice":"system_anniversary_023_add2025_001"},
            {"id":5004,"publishedAt":9000,"closedAt":9999,"characterId":23,"voice":"partvoice_01_023"}
        ]});
        let kcat = build(&kag, |_| true);
        assert_eq!(rows(&kcat, "birthdayGroups").len(), 2, "Kagamine split must handle leading partvoice row");
    }
}
