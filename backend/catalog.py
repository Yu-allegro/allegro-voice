"""Voice catalog grouping & dialogue sidecar export for Allegro Voice."""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

BIRTHDAY_CUE_RE = re.compile(r"^system_(birthday|anniversary)_(\d{3})_add(\d{4})_(\d{3})(?:_.*)?$")
_INVALID_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')

UNIT_LABELS = {
    "piapro": "VIRTUAL SINGER",
    "light_sound": "Leo/need",
    "idol": "MORE MORE JUMP!",
    "street": "Vivid BAD SQUAD",
    "theme_park": "ワンダーランズ×ショウタイム",
    "school_refusal": "25時、ナイトコードで。",
}

UNIT_MODEL_SUFFIX = {
    "light_sound": "band",
    "idol": "idol",
    "street": "street",
    "theme_park": "wonder",
    "school_refusal": "night",
}

DEFAULT_CHAR_ASSETS = (
    "", "01ichika", "02saki", "03honami", "04shiho", "05minori", "06haruka", "07airi", "08shizuku",
    "09kohane", "10an", "11akito", "12touya", "13tsukasa", "14emu", "15nene", "16rui",
    "17kanade", "18mafuyu", "19ena", "20mizuki", "21miku", "22rin", "23len", "24luka", "25meiko", "26kaito",
)

CHARACTER_COLORS = {
    1: "#33AAEE", 2: "#FFDD44", 3: "#EE6666", 4: "#BBDD22", 5: "#FFCCAA", 6: "#99CCFF",
    7: "#FFAACC", 8: "#99EEDD", 9: "#FF6699", 10: "#00BBDD", 11: "#FF7722", 12: "#0077DD",
    13: "#FFBB00", 14: "#FF66BB", 15: "#33DD99", 16: "#BB88EE", 17: "#BB6688", 18: "#8888CC",
    19: "#CCAA88", 20: "#DDAACC", 21: "#33CCBB", 22: "#FFCC11", 23: "#FFEE11", 24: "#FFBBCC",
    25: "#DD4444", 26: "#3366CC",
}


def sanitize_filename(name: str) -> str:
    return _INVALID_FILENAME_RE.sub("_", name).strip() or "voice" if name else "voice"


def _char_display_name(char_row: dict[str, Any] | None, char_id: int) -> tuple[str, str]:
    if not char_row:
        fallback = f"角色 {char_id}"
        return fallback, fallback
    first, given = (char_row.get("firstName") or "").strip(), (char_row.get("givenName") or "").strip()
    full = f"{first} {given}".strip() if first and given else (given or first or f"角色 {char_id}")
    return full, (given or first or full)


def _build_char_asset_index(character_2ds: list[dict[str, Any]]):
    by_unit: dict[tuple[int, str], tuple[tuple[bool, bool, bool], str]] = {}
    by_char: dict[int, tuple[tuple[bool, bool, bool], str]] = {}
    for row in character_2ds:
        if row.get("characterType") != "game_character":
            continue
        char_id, asset_name = row.get("characterId"), (row.get("assetName") or "").strip()
        if not char_id or not asset_name:
            continue
        is_primary = not asset_name.startswith(("v2_sub_", "sub_", "v2_clb", "clb"))
        is_next_grade = bool(row.get("isNextGrade")) or asset_name.startswith("v2_")
        key = (int(char_id), row.get("unit") or "")
        u_score, c_score = (is_primary, is_next_grade, True), (is_primary, is_next_grade, False)
        if key not in by_unit or u_score > by_unit[key][0]:
            by_unit[key] = (u_score, asset_name)
        if int(char_id) not in by_char or c_score > by_char[int(char_id)][0]:
            by_char[int(char_id)] = (c_score, asset_name)
    return by_unit, by_char


def _pick_char_asset(by_unit: dict, by_char: dict, char_id: int, unit: str) -> str:
    u_hit, c_hit = by_unit.get((char_id, unit or "")), by_char.get(char_id)
    if u_hit and c_hit:
        return u_hit[1] if u_hit[0] >= c_hit[0] else c_hit[1]
    if u_hit or c_hit:
        return (u_hit or c_hit)[1]
    return DEFAULT_CHAR_ASSETS[char_id] if 0 < char_id < len(DEFAULT_CHAR_ASSETS) else f"{char_id:02d}char"


def resolve_char_asset_name(character_2ds: list[dict[str, Any]], char_id: int, unit: str) -> str:
    by_unit, by_char = _build_char_asset_index(character_2ds)
    return _pick_char_asset(by_unit, by_char, char_id, unit)


def resolve_motion_bundle_candidates(asset_name: str, bundle_exists=None) -> list[str]:
    base = asset_name[3:] if asset_name.startswith("v2_") else asset_name
    primary = f"live2d/motion/{asset_name}_motion_base"
    counterpart = f"live2d/motion/{base}_motion_base" if asset_name.startswith("v2_") else f"live2d/motion/v2_{base}_motion_base"
    candidates = [primary] if counterpart == primary else [primary, counterpart]
    if bundle_exists is not None:
        if existing := [c for c in candidates if bundle_exists(c)]:
            return existing
    return candidates


def resolve_default_model_bundle(char_id: int, unit: str, asset_name: str, bundle_exists=None) -> str:
    if char_id >= 21:
        suf = UNIT_MODEL_SUFFIX.get(unit or "", "normal")
        raw = [f"live2d/model/{asset_name}_{suf}"]
        if suf != "normal" and asset_name.startswith("v2_"):
            raw.append(f"live2d/model/{asset_name[3:]}_{suf}")
        raw.extend((f"live2d/model/{asset_name}_normal", f"live2d/model/{asset_name}_unit"))
    else:
        raw = [f"live2d/model/{asset_name}_{s}" for s in ("school01", "casual", "normal", "unit")]
    candidates = list(dict.fromkeys(raw))
    if bundle_exists is not None:
        for candidate in candidates:
            if bundle_exists(candidate):
                return candidate
    return candidates[0]


def build_costumes_by_character(
    costume_2ds: list[dict[str, Any]],
    character_2ds: list[dict[str, Any]],
    bundle_exists=None,
) -> dict[int, list[dict[str, Any]]]:
    c2d_by_id = {r["id"]: r for r in character_2ds if "id" in r}
    sortable: list[tuple[tuple[int, int, int, int, int], int, dict[str, Any], str, str, str]] = []
    for row in costume_2ds:
        c2d_id = row.get("character2dId")
        c2d = c2d_by_id.get(c2d_id)
        if not c2d or c2d.get("characterType") != "game_character":
            continue
        char_id, asset = int(c2d.get("characterId") or 0), (row.get("live2dAssetbundleName") or "").strip()
        if not char_id or not asset:
            continue
        bundle = f"live2d/model/{asset}"
        if bundle_exists is not None and not bundle_exists(bundle):
            continue
        is_v2 = bool(c2d.get("isNextGrade")) or asset.startswith("v2_")
        is_derived = ("sub_" in asset) or ("clb" in asset) or ("april" in asset)
        key = (1 if is_derived else 0, 0 if is_v2 else 1, int(c2d_id or 0), int(row.get("seq") or 0), int(row.get("id") or 0))
        sortable.append((key, char_id, row, bundle, asset, c2d.get("unit") or ""))

    sortable.sort(key=lambda item: item[0])
    result: dict[int, list[dict[str, Any]]] = {}
    seen: dict[int, set[str]] = {}
    for _, char_id, row, bundle, asset, unit in sortable:
        if bundle in seen.setdefault(char_id, set()):
            continue
        seen[char_id].add(bundle)
        label = (row.get("name") or "").strip() or asset
        if char_id >= 21 and (unit_label := UNIT_LABELS.get(unit)):
            label = f"{label} · {unit_label}"
        result.setdefault(char_id, []).append({"id": row.get("id"), "bundleName": bundle, "assetName": asset, "label": label, "unit": unit})
    return result


def build_catalog(master: dict[str, list[dict[str, Any]]], bundle_exists=None) -> dict[str, Any]:
    system_rows = sorted(master.get("systemLive2ds", []), key=lambda r: r.get("id", 0))
    game_chars = {r["id"]: r for r in master.get("gameCharacters", []) if "id" in r}
    char_2ds, costume_2ds = master.get("character2ds", []), master.get("costume2ds", [])
    by_unit, by_char = _build_char_asset_index(char_2ds)
    char_names = {cid: _char_display_name(row, cid) for cid, row in game_chars.items()}
    char_support = {cid: (row.get("supportUnitType") or "") for cid, row in game_chars.items()}
    plan_cache: dict[tuple[int, str], tuple[str, str, list[str], str, str, str, str]] = {}

    def get_plan(char_id: int, unit: str):
        if cached := plan_cache.get((char_id, unit)):
            return cached
        full_name = char_names.get(char_id, (f"角色 {char_id}", ""))[0]
        unit_label = UNIT_LABELS.get(unit, "") if char_support.get(char_id) == "full" else ""
        speaker = f"{full_name} ({unit_label})" if unit_label else full_name
        asset_name = _pick_char_asset(by_unit, by_char, char_id, unit)
        model_bundle = resolve_default_model_bundle(char_id, unit, asset_name, bundle_exists)
        motion_cands = resolve_motion_bundle_candidates(asset_name, bundle_exists)
        plan = (full_name, unit_label, motion_cands[1:], speaker, CHARACTER_COLORS.get(char_id, "#33AAEE"), model_bundle, motion_cands[0])
        plan_cache[(char_id, unit)] = plan
        return plan

    def make_entry(row: dict[str, Any]) -> dict[str, Any]:
        char_id, unit = int(row.get("characterId") or 0), (row.get("unit") or "").strip()
        full_name, unit_label, fallbacks, speaker, color, model_b, motion_b = get_plan(char_id, unit)
        ab_name = row.get("assetbundleName") or ""
        return {
            "id": row.get("id"), "characterId": char_id, "characterName": full_name, "unit": unit,
            "unitLabel": unit_label, "speakerLabel": speaker, "accentColor": color,
            "serif": row.get("serif") or "", "voice": row.get("voice") or "",
            "motion": row.get("motion") or "", "expression": row.get("expression") or "",
            "assetbundleName": ab_name, "publishedAt": row.get("publishedAt") or 0,
            "closedAt": row.get("closedAt") or 0, "specialSeasonId": row.get("specialSeasonId") or 0,
            "modelBundleName": model_b, "motionBundleName": motion_b, "motionBundleFallbacks": fallbacks,
            "voiceBundleName": f"sound/system_live2d/voice/{ab_name}",
        }

    windows: dict[tuple[int, int], list[dict[str, Any]]] = {}
    for row in system_rows:
        windows.setdefault((int(row.get("publishedAt") or 0), int(row.get("closedAt") or 0)), []).append(row)

    birthday_groups: list[dict[str, Any]] = []
    used_ids: set[int] = set()
    for (pub, cls), bucket in sorted(windows.items(), key=lambda kv: kv[0][0], reverse=True):
        identities = {
            (m.group(1), int(m.group(2)), int(m.group(3)))
            for row in bucket
            if (v := (row.get("voice") or "")).startswith(("system_birthday_", "system_anniversary_")) and (m := BIRTHDAY_CUE_RE.match(v))
        }
        if len(identities) != 1:
            continue
        kind, target, year = next(iter(identities))
        short_name = char_names.get(target, ("", f"角色 {target}"))[1]
        entries = [make_entry(r) for r in sorted(bucket, key=lambda r: (r.get("characterId", 0), r.get("unit", ""), r.get("id", 0)))]
        used_ids.update(r["id"] for r in bucket)
        if entries:
            birthday_groups.append({
                "key": f"{kind}_{year}_{target:03d}",
                "title": f"{short_name} {year} {'記念日' if kind == 'anniversary' else '誕生日'}",
                "year": year, "targetCharacterId": target, "accentColor": CHARACTER_COLORS.get(target, "#33AAEE"),
                "isBirthday": True, "publishedAt": pub, "closedAt": cls, "entries": entries,
            })

    grouped_other: dict[tuple[int, int], list[dict[str, Any]]] = {}
    for row in system_rows:
        if row.get("id") not in used_ids:
            grouped_other.setdefault((int(row.get("specialSeasonId") or 0), int(row.get("characterId") or 0)), []).append(row)

    other_buckets = sorted(
        ((sid, cid, max(int(x.get("publishedAt") or 0) for x in b), max(int(x.get("closedAt") or 0) for x in b), b)
         for (sid, cid), b in grouped_other.items()),
        key=lambda item: (-item[2], item[1]),
    )
    other_groups = [
        {
            "key": f"home_{sid}_{cid:03d}",
            "title": f"{char_names.get(cid, (f'角色 {cid}', ''))[0]} · {f'季节活动 #{sid}' if sid > 0 else '日常主界面'}",
            "year": 0, "targetCharacterId": cid, "accentColor": CHARACTER_COLORS.get(cid, "#33AAEE"),
            "isBirthday": False, "publishedAt": max_pub, "closedAt": max_cls,
            "entries": [make_entry(r) for r in sorted(bucket, key=lambda r: (-int(r.get("publishedAt") or 0), r.get("id", 0)))],
        }
        for sid, cid, max_pub, max_cls, bucket in other_buckets
    ]
    return {
        "birthdayGroups": birthday_groups,
        "otherGroups": other_groups,
        "costumesByChar": {str(k): v for k, v in build_costumes_by_character(costume_2ds, char_2ds, bundle_exists).items()},
    }


def export_group_text(group: dict[str, Any], output_dir: str | Path) -> tuple[Path, Path]:
    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)
    safe = sanitize_filename(group.get("key") or "voice")
    txt_path, json_path = out / f"{safe}.txt", out / f"{safe}.json"
    entries = group.get("entries") or []

    lines = [f"# {group.get('title', safe)} ({len(entries)} 条)", ""]
    for e in entries:
        lines.extend((f"[{e.get('speakerLabel', '')}] ({e.get('voice', '')})", (e.get("serif") or "").replace("\r\n", "\n"), ""))
    txt_path.write_text("\n".join(lines), encoding="utf-8")

    voices = [
        {
            "systemLive2dId": e.get("id"), "characterId": e.get("characterId"), "characterName": e.get("characterName"),
            "unit": e.get("unit"), "unitLabel": e.get("unitLabel"), "text": e.get("serif"),
            "assetbundleName": e.get("assetbundleName"), "cue": e.get("voice"), "motion": e.get("motion"),
            "expression": e.get("expression"), "modelBundle": e.get("modelBundleName"),
            "motionBundle": e.get("motionBundleName"), "voiceBundle": e.get("voiceBundleName"),
        }
        for e in entries
    ]
    json_path.write_text(json.dumps({"key": group.get("key"), "title": group.get("title"), "count": len(entries), "voices": voices}, ensure_ascii=False, indent=2), encoding="utf-8")
    return txt_path, json_path
