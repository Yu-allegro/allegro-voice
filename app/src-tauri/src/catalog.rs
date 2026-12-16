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
fn color(id: u64) -> String {
    format!("#{}", COLORS.get(id as usize).unwrap_or(&COLORS[0]))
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
    let mut sorted = vec![];
    for item in rows(master, "costume2ds") {
        let id = num(item, "character2dId");
        let Some(ch) = chars.get(&id) else { continue };
        let cid = num(ch, "characterId");
        let asset = text(item, "live2dAssetbundleName").trim();
        let bundle = format!("live2d/model/{asset}");
        if cid == 0 || asset.is_empty() || !exists(&bundle) {
            continue;
        }
        let unit = text(ch, "unit");
        let mut label = text(item, "name").trim().to_owned();
        if label.is_empty() {
            label = asset.into()
        }
        let suffix = unit_info(unit).0;
        if cid >= 21 && !suffix.is_empty() {
            label.push_str(&format!(" · {suffix}"))
        }
        let order = (
            ["sub_", "clb", "april"].iter().any(|s| asset.contains(s)),
            !(ch["isNextGrade"] == true || asset.starts_with("v2_")),
            id,
            num(item, "seq"),
            num(item, "id"),
        );
        sorted.push((order,cid,bundle.clone(),json!({"id":item["id"],"bundleName":bundle,"assetName":asset,"label":label,"unit":unit})));
    }
    sorted.sort_by_key(|x| x.0);
    let mut seen = HashSet::new();
    let mut out: HashMap<u64, Vec<V>> = HashMap::new();
    for (_, id, name, c) in sorted {
        if seen.insert((id, name)) {
            out.entry(id).or_default().push(c)
        }
    }
    json!(out)
}
fn bundles(
    master: &V,
    id: u64,
    unit: &str,
    exists: &impl Fn(&str) -> bool,
) -> (String, Vec<String>) {
    let mut asset = DEFAULTS
        .split_whitespace()
        .nth(id as usize)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{id:02}char"));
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
            row["isNextGrade"] == true || name.starts_with("v2_"),
            text(row, "unit") == unit,
        );
        if Some(score) > best {
            asset = name.to_owned();
            best = Some(score)
        }
    }
    let mut choices = vec![];
    if id >= 21 {
        let suffix = unit_info(unit).1;
        choices.push(format!("{asset}_{suffix}"));
        if let Some(base) = asset.strip_prefix("v2_").filter(|_| suffix != "normal") {
            choices.push(format!("{base}_{suffix}"))
        }
    } else {
        choices.extend([format!("{asset}_school01"), format!("{asset}_casual")])
    }
    choices.extend([format!("{asset}_normal"), format!("{asset}_unit")]);
    let model = choices
        .iter()
        .map(|a| format!("live2d/model/{a}"))
        .find(|s| exists(s))
        .unwrap_or_else(|| format!("live2d/model/{}", choices[0]));
    let other = asset
        .strip_prefix("v2_")
        .map(str::to_owned)
        .unwrap_or_else(|| format!("v2_{asset}"));
    let mut motion = vec![
        format!("live2d/motion/{asset}_motion_base"),
        format!("live2d/motion/{other}_motion_base"),
    ];
    if motion.iter().any(|s| exists(s)) {
        motion.retain(|s| exists(s))
    }
    (model, motion)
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
        let (model, motion) = plans
            .entry((cid, unit.to_owned()))
            .or_insert_with(|| bundles(master, cid, unit, &exists));
        let ab = text(r, "assetbundleName");
        json!({"id":r["id"],"characterId":cid,"characterName":full,"unit":unit,"unitLabel":label,"speakerLabel":speaker,"accentColor":color(cid),"serif":text(r,"serif"),"voice":text(r,"voice"),"motion":text(r,"motion"),"expression":text(r,"expression"),"assetbundleName":ab,"publishedAt":num(r,"publishedAt"),"closedAt":num(r,"closedAt"),"specialSeasonId":num(r,"specialSeasonId"),"modelBundleName":model,"motionBundleName":motion[0],"motionBundleFallbacks":motion[1..],"voiceBundleName":format!("sound/system_live2d/voice/{ab}")})
    };
    let pattern =
        Regex::new(r"^system_(birthday|anniversary)_([0-9]{3})_add([0-9]{4})_[0-9]{3}(?:_.*)?$")
            .unwrap();
    let mut birthday = vec![];
    let mut used = HashSet::new();
    for ((start, end), mut bucket) in windows {
        let ids: HashSet<_> = bucket
            .iter()
            .filter_map(|e| pattern.captures(text(e, "voice")))
            .map(|m| {
                (
                    m[1].to_owned(),
                    m[2].parse::<u64>().unwrap(),
                    m[3].parse::<u64>().unwrap(),
                )
            })
            .collect();
        if ids.len() != 1 {
            continue;
        }
        let (kind, id, year) = ids.into_iter().next().unwrap();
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
    let mut groups: HashMap<_, Vec<&V>> = HashMap::new();
    for r in entries {
        if !used.contains(&num(r, "id")) {
            groups
                .entry((num(r, "specialSeasonId"), num(r, "characterId")))
                .or_default()
                .push(r)
        }
    }
    let mut other = vec![];
    for ((season, id), mut bucket) in groups {
        let first = num(bucket[0], "id");
        bucket.sort_by_key(|r| Reverse(num(r, "publishedAt")));
        let start = num(bucket[0], "publishedAt");
        let end = bucket.iter().map(|r| num(r, "closedAt")).max().unwrap();
        let label = if season == 0 {
            "日常主界面".to_owned()
        } else {
            format!("季节活动 #{season}")
        };
        other.push(((Reverse(start),id,first),json!({"key":format!("home_{season}_{id:03}"),"title":format!("{} · {label}",name(id,false)),"year":0,"targetCharacterId":id,"accentColor":color(id),"isBirthday":false,"publishedAt":start,"closedAt":end,"entries":bucket.iter().map(&mut entry).collect::<Vec<_>>()})))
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
        let (model, motions) = bundles(&master, 21, "street", &|path| {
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
}
