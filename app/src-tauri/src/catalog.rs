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
fn color(id: u64) -> String {
    format!("#{}", COLORS.get(id as usize).unwrap_or(&COLORS[0]))
}
fn default_slug(id: u64) -> String {
    DEFAULTS
        .split_whitespace()
        .nth(id as usize)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{id:02}char"))
}
fn row_is_next_grade(ch: &V) -> bool {
    ch["isNextGrade"] == true || text(ch, "assetName").trim().starts_with("v2_")
}
fn is_story_only_model(asset: &str) -> bool {
    asset.ends_with("_back") || asset.contains("_still_")
}
fn infer_vs_unit(asset: &str, ch_unit: &str) -> &'static str {
    for (token, unit) in [
        ("_band", "light_sound"),
        ("_idol", "idol"),
        ("_street", "street"),
        ("_wonder", "theme_park"),
        ("_night", "school_refusal"),
        ("_normal", "piapro"),
    ] {
        if asset.ends_with(token) || asset.contains(&format!("{token}_")) {
            return unit;
        }
    }
    match ch_unit {
        "light_sound" => "light_sound",
        "idol" => "idol",
        "street" => "street",
        "theme_park" => "theme_park",
        "school_refusal" => "school_refusal",
        _ => "piapro",
    }
}
fn extract_april_year(asset: &str) -> Option<u64> {
    let rest = asset.split_once("april")?.1;
    if let Some(digits) = rest
        .get(..4)
        .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
    {
        return digits.parse().ok();
    }
    if rest.starts_with("001") {
        return Some(2022);
    }
    None
}
fn group_label_zh(raw: &str) -> &str {
    match raw {
        "制服" => "制服",
        "私服" => "私服",
        "ユニット衣装" => "团服",
        "エイプリルフール" => "愚人节",
        other => other,
    }
}
fn format_costume_label(
    cid: u64,
    ch_unit: &str,
    is_v2: bool,
    group_id: u64,
    asset: &str,
    groups: &HashMap<u64, &str>,
) -> String {
    let era = if is_v2 { "升学后" } else { "升学前" };
    if asset.contains("child") {
        return format!("童年（{era}）");
    }
    if asset.contains("clb") {
        return format!("联动服装（{era}）");
    }
    if group_id == 4 || asset.contains("april") {
        let mut label = match extract_april_year(asset) {
            Some(y) => format!("{y} 愚人节"),
            None => "愚人节".to_owned(),
        };
        if asset.contains("_school") {
            label.push_str(" · 校服");
        }
        if cid >= 21 {
            let u = infer_vs_unit(asset, ch_unit);
            if u != "piapro" {
                label.push_str(" · ");
                label.push_str(unit_info(u).0);
            }
        }
        return label;
    }
    let base = match group_id {
        1 if cid >= 21 => "原版服装".to_owned(),
        1 if cid == 17 => "常服".to_owned(),
        1 => "制服".to_owned(),
        2 => "私服".to_owned(),
        3 if cid >= 21 => {
            let u = infer_vs_unit(asset, ch_unit);
            if u == "piapro" {
                "原版服装".to_owned()
            } else {
                format!("{} 团服", unit_info(u).0)
            }
        }
        3 => "团服".to_owned(),
        _ => groups
            .get(&group_id)
            .map(|s| group_label_zh(s.trim()))
            .filter(|s| !s.is_empty())
            .unwrap_or("服装")
            .to_owned(),
    };
    format!("{base}（{era}）")
}
fn is_next_grade(r: &V, archive_grade: &HashMap<u64, bool>) -> bool {
    if let Some(&flag) = archive_grade.get(&num(r, "id")) {
        return flag;
    }
    let published = num(r, "publishedAt");
    if published > 0 {
        return published >= NEXT_GRADE_AT_MS;
    }
    true
}
fn april_year(r: &V) -> Option<u64> {
    if num(r, "specialSeasonId") == 0 {
        return None;
    }
    jst_ymd(num(r, "publishedAt")).map(|d| d.0)
}
fn unit_info(unit: &str) -> (&'static str, &'static str) {
    match unit {
        "light_sound" => ("Leo/need", "band"),
        "idol" => ("MORE MORE JUMP!", "idol"),
        "street" => ("Vivid BAD SQUAD", "street"),
        "theme_park" => ("ワンダーランズ×ショウタイム", "wonder"),
        "school_refusal" => ("25時、ナイトコードで。", "night"),
        "piapro" => ("VIRTUAL SINGER", "normal"),
        _ => ("", "normal"),
    }
}
fn rows<'a>(master: &'a V, key: &str) -> &'a [V] {
    master[key]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}
fn costumes(master: &V, exists: &impl Fn(&str) -> bool) -> V {
    let chars: HashMap<_, _> = rows(master, "character2ds")
        .iter()
        .filter(|c| c["characterType"] == "game_character")
        .map(|c| (num(c, "id"), c))
        .collect();
    let groups: HashMap<_, _> = rows(master, "costume2dGroups")
        .iter()
        .map(|g| (num(g, "id"), text(g, "name")))
        .collect();
    let mut sorted = vec![];
    for item in rows(master, "costume2ds") {
        let c2d_id = num(item, "character2dId");
        let Some(ch) = chars.get(&c2d_id) else {
            continue;
        };
        let cid = num(ch, "characterId");
        let asset = text(item, "live2dAssetbundleName").trim();
        let bundle = format!("live2d/model/{asset}");
        if cid == 0 || asset.is_empty() || is_story_only_model(asset) || !exists(&bundle) {
            continue;
        }
        let ch_unit = text(ch, "unit");
        let group_id = num(item, "costume2dGroupId");
        let is_v2 = row_is_next_grade(ch);
        let label = format_costume_label(cid, ch_unit, is_v2, group_id, asset, &groups);
        let is_special = group_id == 4
            || ["sub_", "clb", "april", "child"]
                .iter()
                .any(|s| asset.contains(s));
        let unit = if cid >= 21 {
            infer_vs_unit(asset, ch_unit)
        } else {
            ch_unit
        };
        let order = (
            is_special,
            !is_v2,
            group_id,
            c2d_id,
            num(item, "seq"),
            num(item, "id"),
        );
        sorted.push((order, cid, bundle, asset.to_owned(), label, unit.to_owned(), item["id"].clone()));
    }
    sorted.sort_by_key(|x| x.0);
    let mut seen = HashSet::new();
    let mut out: HashMap<u64, Vec<V>> = HashMap::new();
    for (_, cid, bundle, asset, label, unit, item_id) in sorted {
        if seen.insert((cid, bundle.clone())) {
            out.entry(cid).or_default().push(json!({
                "id": item_id,
                "bundleName": bundle,
                "assetName": asset,
                "label": label,
                "unit": unit,
            }));
        }
    }
    for items in out.values_mut() {
        let mut counts: HashMap<String, usize> = HashMap::new();
        for item in items.iter() {
            *counts.entry(text(item, "label").to_owned()).or_default() += 1;
        }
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
fn bundles(
    master: &V,
    id: u64,
    unit: &str,
    is_v2: bool,
    april_yr: Option<u64>,
    exists: &impl Fn(&str) -> bool,
) -> (String, Vec<String>) {
    let chars: HashMap<_, _> = rows(master, "character2ds")
        .iter()
        .filter(|c| c["characterType"] == "game_character")
        .map(|c| (num(c, "id"), c))
        .collect();

    let mut picked: Option<(String, &str)> = None;

    // 1. Prefer official April Fools costume matching the same year when available
    if let Some(yr) = april_yr {
        let yr_tag = format!("april{yr}");
        let mut best = None;
        for item in rows(master, "costume2ds") {
            let c2d_id = num(item, "character2dId");
            let Some(ch) = chars.get(&c2d_id) else {
                continue;
            };
            if num(ch, "characterId") != id {
                continue;
            }
            if !unit.is_empty() && text(ch, "unit") != unit {
                continue;
            }
            let asset = text(item, "live2dAssetbundleName").trim();
            if asset.is_empty() || is_story_only_model(asset) {
                continue;
            }
            let year_match = asset.contains(&yr_tag) || (yr == 2022 && asset.contains("april001"));
            if !year_match || !exists(&format!("live2d/model/{asset}")) {
                continue;
            }
            let key = (
                num(item, "costume2dGroupId") != 4,
                row_is_next_grade(ch) != is_v2,
                num(item, "id"),
            );
            if best.as_ref().is_none_or(|(b, _)| key < *b) {
                best = Some((key, (asset.to_owned(), text(ch, "assetName").trim())));
            }
        }
        if let Some((_, hit)) = best {
            picked = Some(hit);
        }
    }

    // 2. Official costume2ds table lookup matching character, unit, era, and default group
    if picked.is_none() {
        let target_group = if id >= 21 && (is_v2 || (!unit.is_empty() && unit != "piapro")) {
            3
        } else {
            1
        };
        let mut best = None;
        for item in rows(master, "costume2ds") {
            let c2d_id = num(item, "character2dId");
            let Some(ch) = chars.get(&c2d_id) else {
                continue;
            };
            if num(ch, "characterId") != id || num(item, "costume2dGroupId") != target_group {
                continue;
            }
            if !unit.is_empty() && text(ch, "unit") != unit {
                continue;
            }
            if row_is_next_grade(ch) != is_v2 {
                continue;
            }
            let asset = text(item, "live2dAssetbundleName").trim();
            if asset.is_empty()
                || is_story_only_model(asset)
                || ["sub_", "clb", "april"].iter().any(|s| asset.contains(s))
                || !exists(&format!("live2d/model/{asset}"))
            {
                continue;
            }
            let key = (c2d_id, num(item, "id"));
            if best.as_ref().is_none_or(|(b, _)| key < *b) {
                best = Some((key, (asset.to_owned(), text(ch, "assetName").trim())));
            }
        }
        if let Some((_, hit)) = best {
            picked = Some(hit);
        }
    }

    // 3. Fallback heuristic for minimal datasets or missing costume2ds table
    let fallback_slug = default_slug(id);
    let (selected_asset, base_slug) = if let Some((asset, ch_asset)) = picked {
        let raw_slug = if !ch_asset.is_empty()
            && !["sub_", "v2_sub_", "clb", "v2_clb"]
                .iter()
                .any(|s| ch_asset.starts_with(s))
        {
            ch_asset
        } else {
            &fallback_slug
        };
        let slug = raw_slug.strip_prefix("v2_").unwrap_or(raw_slug).to_owned();
        (asset, slug)
    } else {
        let mut asset = fallback_slug.clone();
        let mut best = None;
        for row in rows(master, "character2ds") {
            let name = text(row, "assetName").trim();
            if num(row, "characterId") != id
                || row["characterType"] != "game_character"
                || name.is_empty()
            {
                continue;
            }
            let score = (
                !["sub_", "v2_sub_", "clb", "v2_clb"]
                    .iter()
                    .any(|s| name.starts_with(s)),
                row_is_next_grade(row) == is_v2,
                text(row, "unit") == unit,
            );
            if Some(score) > best {
                asset = name.to_owned();
                best = Some(score);
            }
        }
        let base = asset.strip_prefix("v2_").unwrap_or(&asset).to_owned();
        let mut choices = vec![];
        if id >= 21 {
            let suffix = unit_info(unit).1;
            if is_v2 {
                choices.push(format!("{asset}_{suffix}"));
                if asset.starts_with("v2_") && suffix != "normal" {
                    choices.push(format!("{base}_{suffix}"));
                }
            } else {
                choices.push(format!("{base}_{suffix}"));
                if asset != base {
                    choices.push(format!("{asset}_{suffix}"));
                }
            }
        } else if is_v2 {
            choices.extend([format!("{asset}_school01"), format!("{asset}_casual")]);
        } else {
            choices.extend([format!("{base}_normal"), format!("{base}_cloth001")]);
        }
        choices.extend([format!("{asset}_normal"), format!("{asset}_unit")]);
        let selected = choices
            .iter()
            .find(|a| exists(&format!("live2d/model/{a}")))
            .cloned()
            .unwrap_or_else(|| choices[0].clone());
        (selected, base)
    };

    let model = format!("live2d/model/{selected_asset}");
    let mut motion = if selected_asset.starts_with("v2_") {
        vec![
            format!("live2d/motion/v2_{base_slug}_motion_base"),
            format!("live2d/motion/{base_slug}_motion_base"),
        ]
    } else {
        vec![
            format!("live2d/motion/{base_slug}_motion_base"),
            format!("live2d/motion/v2_{base_slug}_motion_base"),
        ]
    };
    if motion.iter().any(|s| exists(s)) {
        motion.retain(|s| exists(s));
    }
    (model, motion)
}

fn jst_ymd(ms: u64) -> Option<(u64, u32, u32)> {
    if ms == 0 {
        return None;
    }
    let days = ((ms / 1000) as i64 + 9 * 3600).div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + i64::from(m <= 2);
    (year > 0).then_some((year as u64, m, d))
}

fn holiday_meta(
    ymd: Option<(u64, u32, u32)>,
    code: &str,
    is_old: bool,
) -> (&'static str, &'static str, &'static str) {
    match ymd {
        Some((_, 4, 1)) => return ("april_fool", "愚人节", "#9B7BF2"),
        Some((_, 1, 1..=3)) => return ("new_year", "元旦", "#E85D75"),
        Some((_, 2, 2..=6)) => return ("setsubun", "节分", "#E07A5F"),
        Some((_, 2, 14)) => return ("valentine", "情人节", "#F06292"),
        Some((_, 3, 3)) => return ("hinamatsuri", "女儿节", "#F28FB0"),
        Some((_, 3, 14)) => return ("white_day", "白色情人节", "#64B5F6"),
        Some((_, 7, 7)) => return ("tanabata", "七夕", "#5C8AE6"),
        Some((_, 10, 31)) => return ("halloween", "万圣节", "#E68A3E"),
        Some((_, 12, 25)) => return ("christmas", "圣诞节", "#4FA8E8"),
        Some((_, 12, 30..=31)) => return ("year_end", "年末", "#7E8CE0"),
        _ => {}
    }
    match (code, is_old) {
        ("006", true) if matches!(ymd, Some((_, 4, _))) => ("april_fool", "愚人节", "#9B7BF2"),
        ("001", _) => ("new_year", "元旦", "#E85D75"),
        ("002", _) => ("setsubun", "节分", "#E07A5F"),
        ("003", _) => ("valentine", "情人节", "#F06292"),
        ("004", _) => ("hinamatsuri", "女儿节", "#F28FB0"),
        ("005", _) => ("white_day", "白色情人节", "#64B5F6"),
        ("010", _) | ("006", false) => ("tanabata", "七夕", "#5C8AE6"),
        ("007", _) => ("halloween", "万圣节", "#E68A3E"),
        ("008", _) => ("christmas", "圣诞节", "#4FA8E8"),
        ("009", _) => ("year_end", "年末", "#7E8CE0"),
        _ => ("", "节日限定", "#7E8CE0"),
    }
}

fn classify_other_window(
    start: u64,
    bucket: &[&V],
    holiday_add_re: &Regex,
    holiday_old_re: &Regex,
    season_re: &Regex,
) -> Option<(String, String, u64, &'static str)> {
    let ymd = jst_ymd(start);
    let y = ymd.map(|d| d.0).unwrap_or(0);

    let max_ss = bucket
        .iter()
        .map(|r| num(r, "specialSeasonId"))
        .max()
        .unwrap_or(0);
    if max_ss > 0 {
        if let Some((yr, 4, 1)) = ymd {
            return Some((
                format!("holiday_{yr}_april_fool"),
                format!("{yr} 愚人节"),
                yr,
                "#9B7BF2",
            ));
        }
        return Some((
            format!("special_season_{max_ss}"),
            if y > 0 {
                format!("{y} 特殊季节活动")
            } else {
                format!("特殊季节活动 #{max_ss}")
            },
            y,
            "#9B7BF2",
        ));
    }

    let holiday_hit = bucket
        .iter()
        .find_map(|r| {
            holiday_add_re.captures(text(r, "voice")).map(|m| {
                let yr = m
                    .get(2)
                    .and_then(|s| s.as_str().parse::<u64>().ok())
                    .unwrap_or(y);
                (m[1].to_owned(), yr, false)
            })
        })
        .or_else(|| {
            bucket.iter().find_map(|r| {
                holiday_old_re
                    .captures(text(r, "voice"))
                    .map(|m| (m[1].to_owned(), y, true))
            })
        });
    if let Some((code, yr, is_old)) = holiday_hit {
        let (slug, label, accent) = holiday_meta(ymd, &code, is_old);
        let slug = if slug.is_empty() {
            format!("code_{code}")
        } else {
            slug.to_owned()
        };
        let key = if yr > 0 {
            format!("holiday_{yr}_{slug}")
        } else {
            format!("holiday_{slug}")
        };
        let title = if yr > 0 {
            format!("{yr} {label}")
        } else {
            label.to_owned()
        };
        return Some((key, title, yr, accent));
    }

    if let Some(m) = bucket
        .iter()
        .find_map(|r| season_re.captures(text(r, "voice")))
    {
        let season = &m[1];
        let (label, accent) = match season {
            "spring" => ("春季", "#F28FB0"),
            "summer" => ("夏季", "#2BB8C8"),
            "autumn" => ("秋季", "#E68A3E"),
            _ => ("冬季", "#4FA8E8"),
        };
        let key = if y > 0 {
            format!("season_{y}_{season}")
        } else {
            format!("season_{season}")
        };
        let title = if y > 0 {
            format!("{y} {label}")
        } else {
            label.to_owned()
        };
        return Some((key, title, y, accent));
    }

    if bucket
        .iter()
        .any(|r| text(r, "voice").starts_with("system_3rdaniv_"))
    {
        let key = if y > 0 {
            format!("special_{y}_3rdaniv")
        } else {
            "special_3rdaniv".to_owned()
        };
        let title = if y > 0 {
            format!("{y} 三周年纪念")
        } else {
            "三周年纪念".to_owned()
        };
        return Some((key, title, y, "#F2A93B"));
    }

    None
}

type Occasion = (String, u64, u64);

fn occasion_groups<'a>(bucket: Vec<&'a V>, pattern: &Regex) -> Vec<(Occasion, Vec<&'a V>)> {
    let start = num(bucket[0], "publishedAt");
    // The 2020 release only has partvoice rows, with no target in the cue name.
    if start == 1_608_994_800_000 {
        return [(22, 614..=619), (23, 620..=625)]
            .into_iter()
            .filter_map(|(target, ids)| {
                let lines: Vec<_> = bucket
                    .iter()
                    .copied()
                    .filter(|r| ids.contains(&num(r, "id")))
                    .collect();
                (!lines.is_empty()).then(|| (("anniversary".into(), target, 2020), lines))
            })
            .collect();
    }

    let mut markers = Vec::new();
    for (index, row) in bucket.iter().enumerate() {
        let voice = text(row, "voice");
        let Some(m) = pattern.captures(voice) else {
            continue;
        };
        let id = m[2].parse::<u64>().unwrap();
        let year = match m.get(3) {
            // Only the 2021 Kagamine cues omit the year in this window.
            None if start == 1_640_530_800_000
                && matches!(id, 22 | 23)
                && &m[1] == "anniversary" =>
            {
                2021
            }
            None => continue,
            Some(s) => s.as_str().parse::<u64>().unwrap(),
        };
        let key = (m[1].to_owned(), id, year);
        if markers.last().is_none_or(|(_, last)| last != &key) {
            markers.push((index, key));
        }
    }
    match markers.as_slice() {
        [(_, key)] => vec![(key.clone(), bucket)],
        // Rows are ordered by master ID. Each target's named cues are followed
        // by its virtual singers, even when Len comes first (2024).
        [(0, a), (split, b)]
            if a.0 == "anniversary"
                && b.0 == "anniversary"
                && a.2 == b.2
                && matches!((a.1, b.1), (22, 23) | (23, 22)) =>
        {
            let mut first = bucket;
            let second = first.split_off(*split);
            vec![(a.clone(), first), (b.clone(), second)]
        }
        _ => vec![],
    }
}

pub fn build(master: &V, exists: impl Fn(&str) -> bool) -> V {
    let people: HashMap<_, _> = rows(master, "gameCharacters")
        .iter()
        .map(|c| (num(c, "id"), c))
        .collect();
    let name = |id: u64, short: bool| {
        let ch = people.get(&id).copied().unwrap_or(&V::Null);
        let (a, b) = (text(ch, "firstName").trim(), text(ch, "givenName").trim());
        if short && !b.is_empty() {
            b.into()
        } else if a.is_empty() && b.is_empty() {
            format!("角色 {id}")
        } else {
            format!("{a} {b}").trim().to_owned()
        }
    };
    let archive_grade: HashMap<u64, bool> = rows(master, "characterArchiveVoices")
        .iter()
        .filter(|r| r["characterArchiveVoiceType"] == "comment_live_top")
        .filter_map(|r| {
            let ext = num(r, "externalId");
            let flag = r["isNextGrade"].as_bool()?;
            (ext > 0).then_some((ext, flag))
        })
        .collect();
    let mut plans = HashMap::new();
    let mut entries = rows(master, "systemLive2ds").iter().collect::<Vec<_>>();
    entries.sort_by_key(|e| num(e, "id"));
    let mut windows: HashMap<_, Vec<&V>> = HashMap::new();
    for &r in &entries {
        windows
            .entry((num(r, "publishedAt"), num(r, "closedAt")))
            .or_default()
            .push(r)
    }
    let mut entry = |r: &&V| {
        let cid = num(r, "characterId");
        let unit = text(r, "unit").trim();
        let full = name(cid, false);
        let label = if people
            .get(&cid)
            .is_some_and(|c| c["supportUnitType"] == "full")
        {
            unit_info(unit).0
        } else {
            ""
        };
        let speaker = if label.is_empty() {
            full.clone()
        } else {
            format!("{full} ({label})")
        };
        let is_v2 = is_next_grade(r, &archive_grade);
        let april_yr = april_year(r);
        let (model, motion) = plans
            .entry((cid, unit.to_owned(), is_v2, april_yr))
            .or_insert_with(|| bundles(master, cid, unit, is_v2, april_yr, &exists));
        let ab = text(r, "assetbundleName");
        json!({"id":r["id"],"characterId":cid,"characterName":full,"unit":unit,"unitLabel":label,"speakerLabel":speaker,"accentColor":color(cid),"serif":text(r,"serif"),"voice":text(r,"voice"),"motion":text(r,"motion"),"expression":text(r,"expression"),"assetbundleName":ab,"publishedAt":num(r,"publishedAt"),"closedAt":num(r,"closedAt"),"specialSeasonId":num(r,"specialSeasonId"),"modelBundleName":model,"motionBundleName":motion[0],"motionBundleFallbacks":motion[1..],"voiceBundleName":format!("sound/system_live2d/voice/{ab}")})
    };
    let pattern =
        Regex::new(r"^system_(birthday|anniversary)_([0-9]{3})_?add([0-9]{4})?_[0-9]{3}(?:_.*)?$")
            .unwrap();
    let holiday_add_re =
        Regex::new(r"^system_holiday_([0-9]{3})_add([0-9]{4})?_[0-9]{3}").unwrap();
    let holiday_old_re = Regex::new(r"^system_holiday_[0-9]{3}_([0-9]{3})(?:_[0-9]{3})?$").unwrap();
    let season_re = Regex::new(r"^system_(spring|summer|autumn|winter)_").unwrap();
    let mut birthday = vec![];
    let mut used = HashSet::new();
    for ((kind, id, year), mut bucket) in windows
        .into_values()
        .flat_map(|rows| occasion_groups(rows, &pattern))
    {
        let start = num(bucket[0], "publishedAt");
        let end = num(bucket[0], "closedAt");
        let suffix = if kind == "anniversary" {
            "記念日"
        } else {
            "誕生日"
        };
        bucket.sort_by(|a, b| {
            (num(a, "characterId"), text(a, "unit"), num(a, "id")).cmp(&(
                num(b, "characterId"),
                text(b, "unit"),
                num(b, "id"),
            ))
        });
        used.extend(bucket.iter().map(|e| num(e, "id")));
        birthday.push(json!({"key":format!("{kind}_{year}_{id:03}"),"title":format!("{} {year} {suffix}",name(id,true)),"year":year,"targetCharacterId":id,"accentColor":color(id),"isBirthday":true,"publishedAt":start,"closedAt":end,"entries":bucket.iter().map(&mut entry).collect::<Vec<_>>()}));
    }
    birthday.sort_by_key(|g| (Reverse(num(g, "publishedAt")), num(&g["entries"][0], "id")));
    let mut rem_windows: HashMap<(u64, u64), Vec<&V>> = HashMap::new();
    for r in entries {
        if !used.contains(&num(r, "id")) {
            rem_windows
                .entry((num(r, "publishedAt"), num(r, "closedAt")))
                .or_default()
                .push(r);
        }
    }
    let mut event_groups: HashMap<String, (String, u64, &'static str, Vec<&V>)> = HashMap::new();
    let mut home_by_char: HashMap<u64, Vec<&V>> = HashMap::new();
    for ((start, _), bucket) in rem_windows {
        if let Some((key, title, year, accent)) =
            classify_other_window(start, &bucket, &holiday_add_re, &holiday_old_re, &season_re)
        {
            event_groups
                .entry(key)
                .or_insert_with(|| (title, year, accent, Vec::new()))
                .3
                .extend(bucket);
        } else {
            for r in bucket {
                home_by_char
                    .entry(num(r, "characterId"))
                    .or_default()
                    .push(r);
            }
        }
    }
    let mut other = vec![];
    for (key, (title, year, accent, mut bucket)) in event_groups {
        bucket.sort_by(|a, b| {
            (num(a, "characterId"), text(a, "unit"), num(a, "id")).cmp(&(
                num(b, "characterId"),
                text(b, "unit"),
                num(b, "id"),
            ))
        });
        let start = bucket
            .iter()
            .map(|r| num(r, "publishedAt"))
            .filter(|&ts| ts > 0)
            .min()
            .unwrap_or(0);
        let end = bucket
            .iter()
            .map(|r| num(r, "closedAt"))
            .max()
            .unwrap_or(0);
        let first = num(bucket[0], "id");
        other.push((
            (false, Reverse(start), 0u64, first),
            json!({"key":key,"title":title,"year":year,"targetCharacterId":0,"accentColor":accent,"isBirthday":false,"publishedAt":start,"closedAt":end,"entries":bucket.iter().map(&mut entry).collect::<Vec<_>>()}),
        ));
    }
    for (id, mut bucket) in home_by_char {
        bucket.sort_by_key(|r| (Reverse(num(r, "publishedAt")), num(r, "id")));
        let first = num(bucket[0], "id");
        let start = num(bucket[0], "publishedAt");
        let end = bucket
            .iter()
            .map(|r| num(r, "closedAt"))
            .max()
            .unwrap_or(0);
        other.push((
            (true, Reverse(0u64), id, first),
            json!({"key":format!("home_0_{id:03}"),"title":format!("{} · 日常主界面",name(id,false)),"year":0,"targetCharacterId":id,"accentColor":color(id),"isBirthday":false,"publishedAt":start,"closedAt":end,"entries":bucket.iter().map(&mut entry).collect::<Vec<_>>()}),
        ));
    }
    other.sort_by_key(|v| v.0);
    json!({"birthdayGroups":birthday,"otherGroups":other.into_iter().map(|v|v.1).collect::<Vec<_>>(),"costumesByChar":costumes(master,&exists)})
}

pub fn export_text(group: &V, out: &Path) -> Result<V> {
    let key = text(group, "key");
    ensure!(
        !key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
        "分组无效"
    );
    let items = rows(group, "entries");
    let mut lines = vec![
        format!("# {} ({} 条)", text(group, "title"), items.len()),
        String::new(),
    ];
    let mut voices = vec![];
    for e in items {
        lines.extend([
            format!("[{}] ({})", text(e, "speakerLabel"), text(e, "voice")),
            text(e, "serif").replace("\r\n", "\n"),
            String::new(),
        ]);
        voices.push(json!({"systemLive2dId":e["id"],"characterId":e["characterId"],"characterName":e["characterName"],"unit":e["unit"],"unitLabel":e["unitLabel"],"text":e["serif"],"assetbundleName":e["assetbundleName"],"cue":e["voice"],"motion":e["motion"],"expression":e["expression"],"modelBundle":e["modelBundleName"],"motionBundle":e["motionBundleName"],"voiceBundle":e["voiceBundleName"]}))
    }
    let txt = out.join(format!("{key}.txt"));
    let data = out.join(format!("{key}.json"));
    atomic(&txt, lines.join("\n").as_bytes())?;
    atomic(
        &data,
        &serde_json::to_vec_pretty(
            &json!({"key":key,"title":group["title"],"count":voices.len(),"voices":voices}),
        )?,
    )?;
    Ok(json!({"txtPath":txt,"jsonPath":data}))
}

#[cfg(test)]
mod tests {
    use super::*;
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
            ("anniversary_2020_022", [614, 619]),
            ("anniversary_2020_023", [620, 625]),
            ("anniversary_2021_022", [1333, 1355]),
            ("anniversary_2021_023", [1364, 1380]),
            ("anniversary_2024_022", [4972, 5002]),
            ("anniversary_2024_023", [4941, 4971]),
        ] {
            let group = groups.iter().find(|g| g["key"] == key).unwrap();
            assert_eq!(
                rows(group, "entries")
                    .iter()
                    .map(|e| num(e, "id"))
                    .collect::<Vec<_>>(),
                ids
            );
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
        assert_eq!(group["key"], "birthday_2026_001");
        assert_eq!(group["entries"][0]["id"], 3);
        assert_eq!(group["entries"][1]["id"], 2);
        assert_eq!(cat["otherGroups"][0]["entries"][0]["id"], 1);
    }
    #[test]
    fn virtual_singer_prefers_the_matching_unit_and_existing_motion() {
        let master = json!({"character2ds":[
            {"characterType":"game_character","characterId":21,"assetName":"v2_21miku","unit":"piapro"}
        ]});
        let (model, motions) = bundles(&master, 21, "street", true, None, &|path| {
            matches!(
                path,
                "live2d/model/21miku_street"
                    | "live2d/model/v2_21miku_normal"
                    | "live2d/motion/21miku_motion_base"
            )
        });
        assert_eq!(model, "live2d/model/21miku_street");
        assert_eq!(motions, ["live2d/motion/21miku_motion_base"]);
    }

    #[test]
    fn grade_era_selects_matching_model_and_motion_generation() {
        let pre_pub = 1_694_185_200_000u64; // 2023-09-09 JST
        let post_pub = NEXT_GRADE_AT_MS; // 2023-09-30 JST
        let master = json!({
            "character2ds": [
                {"id": 1, "characterType": "game_character", "characterId": 1, "isNextGrade": false, "unit": "light_sound", "assetName": "01ichika"},
                {"id": 278, "characterType": "game_character", "characterId": 1, "isNextGrade": true, "unit": "light_sound", "assetName": "v2_01ichika"},
                {"id": 21, "characterType": "game_character", "characterId": 21, "isNextGrade": false, "unit": "piapro", "assetName": "21miku"},
                {"id": 22, "characterType": "game_character", "characterId": 21, "isNextGrade": false, "unit": "light_sound", "assetName": "21miku"},
                {"id": 298, "characterType": "game_character", "characterId": 21, "isNextGrade": true, "unit": "piapro", "assetName": "v2_21miku"},
                {"id": 299, "characterType": "game_character", "characterId": 21, "isNextGrade": true, "unit": "light_sound", "assetName": "v2_21miku"}
            ],
            "costume2ds": [
                {"id": 1, "costume2dGroupId": 1, "character2dId": 1, "live2dAssetbundleName": "01ichika_normal"},
                {"id": 367, "costume2dGroupId": 1, "character2dId": 278, "live2dAssetbundleName": "v2_01ichika_school01"},
                {"id": 21, "costume2dGroupId": 1, "character2dId": 21, "live2dAssetbundleName": "21miku_normal"},
                {"id": 84, "costume2dGroupId": 3, "character2dId": 22, "live2dAssetbundleName": "21miku_band"},
                {"id": 427, "costume2dGroupId": 3, "character2dId": 298, "live2dAssetbundleName": "v2_21miku_normal"},
                {"id": 428, "costume2dGroupId": 3, "character2dId": 299, "live2dAssetbundleName": "v2_21miku_band"}
            ],
            "characterArchiveVoices": [
                {"id": 100, "characterArchiveVoiceType": "comment_live_top", "externalId": 11, "isNextGrade": false},
                {"id": 101, "characterArchiveVoiceType": "comment_live_top", "externalId": 12, "isNextGrade": true}
            ],
            "systemLive2ds": [
                {"id": 11, "characterId": 1, "unit": "light_sound", "publishedAt": post_pub, "voice": "partvoice_01_001"},
                {"id": 12, "characterId": 1, "unit": "light_sound", "publishedAt": pre_pub, "voice": "partvoice_02_001"},
                {"id": 13, "characterId": 21, "unit": "piapro", "publishedAt": pre_pub, "voice": "partvoice_01_021"},
                {"id": 14, "characterId": 21, "unit": "piapro", "publishedAt": post_pub, "voice": "partvoice_02_021"},
                {"id": 15, "characterId": 21, "unit": "light_sound", "publishedAt": pre_pub, "voice": "partvoice_01_021_band"},
                {"id": 16, "characterId": 21, "unit": "light_sound", "publishedAt": post_pub, "voice": "partvoice_02_021_band"}
            ]
        });
        let cat = build(&master, |_| true);
        let find_entry = |id: u64| {
            rows(&cat, "otherGroups")
                .iter()
                .flat_map(|g| rows(g, "entries"))
                .find(|e| num(e, "id") == id)
                .unwrap()
        };
        // Archive isNextGrade overrides publishedAt when present
        assert_eq!(find_entry(11)["modelBundleName"], "live2d/model/01ichika_normal");
        assert_eq!(find_entry(11)["motionBundleName"], "live2d/motion/01ichika_motion_base");
        assert_eq!(find_entry(12)["modelBundleName"], "live2d/model/v2_01ichika_school01");
        assert_eq!(find_entry(12)["motionBundleName"], "live2d/motion/v2_01ichika_motion_base");
        // Fallback to NEXT_GRADE_AT_MS when not archived
        assert_eq!(find_entry(13)["modelBundleName"], "live2d/model/21miku_normal");
        assert_eq!(find_entry(14)["modelBundleName"], "live2d/model/v2_21miku_normal");
        assert_eq!(find_entry(15)["modelBundleName"], "live2d/model/21miku_band");
        assert_eq!(find_entry(16)["modelBundleName"], "live2d/model/v2_21miku_band");
    }

    #[test]
    fn april_fools_uses_matching_year_model_and_falls_back_when_missing() {
        let af_2026 = 1_774_969_201_000u64; // 2026-04-01 JST
        let master = json!({
            "character2ds": [
                {"id": 278, "characterType": "game_character", "characterId": 1, "isNextGrade": true, "unit": "light_sound", "assetName": "v2_01ichika"},
                {"id": 298, "characterType": "game_character", "characterId": 21, "isNextGrade": true, "unit": "piapro", "assetName": "v2_21miku"}
            ],
            "costume2ds": [
                {"id": 367, "costume2dGroupId": 1, "character2dId": 278, "live2dAssetbundleName": "v2_01ichika_school01"},
                {"id": 621, "costume2dGroupId": 4, "character2dId": 278, "live2dAssetbundleName": "v2_01ichika_april2026"},
                {"id": 427, "costume2dGroupId": 3, "character2dId": 298, "live2dAssetbundleName": "v2_21miku_normal"}
            ],
            "systemLive2ds": [
                {"id": 1, "characterId": 1, "unit": "light_sound", "specialSeasonId": 5, "publishedAt": af_2026, "closedAt": af_2026 + 1000, "voice": "system_holiday_001_006_009"},
                {"id": 2, "characterId": 21, "unit": "piapro", "specialSeasonId": 5, "publishedAt": af_2026, "closedAt": af_2026 + 1000, "voice": "system_holiday_021_006_009"}
            ]
        });
        let cat = build(&master, |_| true);
        let entries = rows(&rows(&cat, "otherGroups")[0], "entries");
        let ichika = entries.iter().find(|e| num(e, "id") == 1).unwrap();
        let miku = entries.iter().find(|e| num(e, "id") == 2).unwrap();
        assert_eq!(ichika["modelBundleName"], "live2d/model/v2_01ichika_april2026");
        assert_eq!(ichika["motionBundleName"], "live2d/motion/v2_01ichika_motion_base");
        assert_eq!(miku["modelBundleName"], "live2d/model/v2_21miku_normal");
    }

    #[test]
    fn costumes_have_readable_unique_chinese_labels_and_filter_story_only_models() {
        let master = json!({
            "costume2dGroups": [
                {"id": 1, "name": "制服"},
                {"id": 2, "name": "私服"},
                {"id": 3, "name": "ユニット衣装"},
                {"id": 4, "name": "エイプリルフール"}
            ],
            "character2ds": [
                {"id": 1, "characterType": "game_character", "characterId": 1, "isNextGrade": false, "unit": "light_sound", "assetName": "01ichika"},
                {"id": 278, "characterType": "game_character", "characterId": 1, "isNextGrade": true, "unit": "light_sound", "assetName": "v2_01ichika"},
                {"id": 352, "characterType": "game_character", "characterId": 1, "isNextGrade": true, "unit": "light_sound", "assetName": "v2_sub_child10_ichika"},
                {"id": 488, "characterType": "game_character", "characterId": 1, "isNextGrade": true, "unit": "light_sound", "assetName": "v2_sub_child_ichika"},
                {"id": 17, "characterType": "game_character", "characterId": 17, "isNextGrade": true, "unit": "school_refusal", "assetName": "v2_17kanade"},
                {"id": 20, "characterType": "game_character", "characterId": 20, "isNextGrade": true, "unit": "school_refusal", "assetName": "v2_20mizuki"},
                {"id": 22, "characterType": "game_character", "characterId": 22, "isNextGrade": false, "unit": "piapro", "assetName": "22rin"}
            ],
            "costume2ds": [
                {"id": 1, "costume2dGroupId": 1, "character2dId": 1, "live2dAssetbundleName": "01ichika_normal"},
                {"id": 367, "costume2dGroupId": 1, "character2dId": 278, "live2dAssetbundleName": "v2_01ichika_school01"},
                {"id": 387, "costume2dGroupId": 2, "character2dId": 278, "live2dAssetbundleName": "v2_01ichika_casual"},
                {"id": 407, "costume2dGroupId": 3, "character2dId": 278, "live2dAssetbundleName": "v2_01ichika_unit"},
                {"id": 481, "costume2dGroupId": 1, "character2dId": 352, "live2dAssetbundleName": "v2_sub_child10_ichika"},
                {"id": 677, "costume2dGroupId": 1, "character2dId": 488, "live2dAssetbundleName": "v2_sub_child_ichika"},
                {"id": 621, "costume2dGroupId": 4, "character2dId": 278, "live2dAssetbundleName": "v2_01ichika_april2026"},
                {"id": 17, "costume2dGroupId": 1, "character2dId": 17, "live2dAssetbundleName": "v2_17kanade_casual"},
                {"id": 20, "costume2dGroupId": 1, "character2dId": 20, "live2dAssetbundleName": "v2_20mizuki_school01"},
                {"id": 21, "costume2dGroupId": 1, "character2dId": 20, "live2dAssetbundleName": "v2_20mizuki_school_back"},
                {"id": 22, "costume2dGroupId": 1, "character2dId": 20, "live2dAssetbundleName": "v2_20mizuki_still_nig19"},
                {"id": 23, "costume2dGroupId": 3, "character2dId": 22, "live2dAssetbundleName": "22rin_idol"},
                {"id": 24, "costume2dGroupId": 3, "character2dId": 22, "live2dAssetbundleName": "clb01_22rin"},
                {"id": 25, "costume2dGroupId": 3, "character2dId": 22, "live2dAssetbundleName": "clb01_22rin02"}
            ]
        });
        let map = costumes(&master, &|_| true);
        let labels = |cid: &str| -> Vec<String> {
            rows(&map, cid)
                .iter()
                .map(|c| text(c, "label").to_owned())
                .collect()
        };
        let ichika = labels("1");
        assert_eq!(
            ichika,
            vec![
                "制服（升学后）",
                "私服（升学后）",
                "团服（升学后）",
                "制服（升学前）",
                "童年（升学后） 1",
                "童年（升学后） 2",
                "2026 愚人节",
            ]
        );
        assert_eq!(labels("17"), vec!["常服（升学后）"]);
        assert_eq!(labels("20"), vec!["制服（升学后）"]);
        assert_eq!(
            labels("22"),
            vec![
                "MORE MORE JUMP! 团服（升学前）",
                "联动服装（升学前） 1",
                "联动服装（升学前） 2",
            ]
        );
    }

    #[test]
    fn holiday_and_april_fools_group_all_speakers_together() {
        // 2026-12-25 00:00:00 JST = 2026-12-24 15:00:00 UTC
        let xmas_pub = 1_798_124_400_000u64;
        // 2026-04-01 00:00:01 JST = 2026-03-31 15:00:01 UTC
        let af_pub = 1_774_969_201_000u64;
        assert_eq!(jst_ymd(xmas_pub), Some((2026, 12, 25)));
        assert_eq!(jst_ymd(af_pub), Some((2026, 4, 1)));
        let master = json!({"gameCharacters":[{"id":1,"firstName":"星乃","givenName":"一歌"}],"systemLive2ds":[
            {"id":1,"characterId":1,"voice":"partvoice_01_001","publishedAt":0,"closedAt":0},
            {"id":100,"characterId":21,"unit":"piapro","voice":"partvoice_20_021_piapro","publishedAt":xmas_pub,"closedAt":xmas_pub + 1000},
            {"id":101,"characterId":1,"unit":"light_sound","voice":"system_holiday_008_add2026_001","publishedAt":xmas_pub,"closedAt":xmas_pub + 1000},
            {"id":200,"characterId":1,"unit":"light_sound","voice":"system_holiday_001_006_009","specialSeasonId":5,"publishedAt":af_pub,"closedAt":af_pub + 1000},
            {"id":201,"characterId":2,"unit":"light_sound","voice":"system_holiday_002_006_009","specialSeasonId":5,"publishedAt":af_pub,"closedAt":af_pub + 1000}
        ]});
        let cat = build(&master, |_| true);
        let others = rows(&cat, "otherGroups");
        assert_eq!(others.len(), 3);
        assert_eq!(others[0]["key"], "holiday_2026_christmas");
        assert_eq!(others[0]["title"], "2026 圣诞节");
        assert_eq!(others[0]["targetCharacterId"], 0);
        assert_eq!(
            rows(&others[0], "entries")
                .iter()
                .map(|e| num(e, "characterId"))
                .collect::<Vec<_>>(),
            vec![1, 21]
        );
        assert_eq!(others[1]["key"], "holiday_2026_april_fool");
        assert_eq!(others[1]["title"], "2026 愚人节");
        assert_eq!(rows(&others[1], "entries").len(), 2);
        assert_eq!(others[2]["key"], "home_0_001");
        assert_eq!(others[2]["targetCharacterId"], 1);
    }

    #[test]
    fn seasonal_subwindows_merge_by_year_and_season() {
        // 2024-11-30 15:00:00 JST & 2024-12-06 00:00:00 JST
        let win_main = 1_732_946_400_000u64;
        let win_sub = 1_733_410_800_000u64;
        let win_end = 1_740_722_400_000u64;
        let master = json!({"systemLive2ds":[
            {"id":1,"characterId":1,"voice":"system_winter_001_008","publishedAt":win_main,"closedAt":win_end},
            {"id":2,"characterId":20,"voice":"system_winter_020_008","publishedAt":win_sub,"closedAt":win_end}
        ]});
        let cat = build(&master, |_| true);
        let others = rows(&cat, "otherGroups");
        assert_eq!(others.len(), 1);
        assert_eq!(others[0]["key"], "season_2024_winter");
        assert_eq!(others[0]["title"], "2024 冬季");
        assert_eq!(others[0]["publishedAt"], win_main);
        assert_eq!(others[0]["closedAt"], win_end);
        assert_eq!(rows(&others[0], "entries").len(), 2);
    }

    #[test]
    fn birthday_without_underscore_before_add_is_recognized_without_false_positive_on_legacy() {
        let master = json!({"gameCharacters":[{"id":3,"givenName":"穂波"}],"systemLive2ds":[
            {"id":1,"characterId":3,"voice":"system_birthday_003add2024_001","publishedAt":100,"closedAt":200},
            {"id":2,"characterId":17,"voice":"system_birthday_017_003","publishedAt":50,"closedAt":60}
        ]});
        let cat = build(&master, |_| true);
        let bds = rows(&cat, "birthdayGroups");
        assert_eq!(bds.len(), 1);
        assert_eq!(bds[0]["key"], "birthday_2024_003");
        let others = rows(&cat, "otherGroups");
        assert_eq!(others.len(), 1);
        assert_eq!(others[0]["key"], "home_0_017");
    }

    #[test]
    fn all_generated_keys_pass_export_text_validation() {
        let xmas_pub = 1_798_124_400_000u64;
        let af_pub = 1_774_969_201_000u64;
        let win_pub = 1_732_946_400_000u64;
        let master = json!({"systemLive2ds":[
            {"id":1,"characterId":1,"voice":"system_holiday_008_add2026_001","publishedAt":xmas_pub},
            {"id":2,"characterId":1,"voice":"system_holiday_001_006_009","specialSeasonId":5,"publishedAt":af_pub},
            {"id":3,"characterId":1,"voice":"system_winter_001_008","publishedAt":win_pub},
            {"id":4,"characterId":1,"voice":"system_3rdaniv_001","publishedAt":1_696_000_000_000u64},
            {"id":5,"characterId":1,"voice":"partvoice_01_001","publishedAt":0}
        ]});
        let cat = build(&master, |_| true);
        for g in rows(&cat, "otherGroups") {
            let key = text(g, "key");
            assert!(
                !key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
                "invalid key: {key}"
            );
        }
    }
}
