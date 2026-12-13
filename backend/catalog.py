"""Voice catalog grouping & dialogue sidecar export for Allegro Voice."""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

BIRTHDAY_CUE_RE = re.compile(r"^system_(birthday|anniversary)_(\d{3})_add(\d{4})_(\d{3})(?:_.*)?$")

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

DEFAULT_CHAR_ASSETS = [
    "",
    "01ichika", "02saki", "03honami", "04shiho",
    "05minori", "06haruka", "07airi", "08shizuku",
    "09kohane", "10an", "11akito", "12touya",
    "13tsukasa", "14emu", "15nene", "16rui",
    "17kanade", "18mafuyu", "19ena", "20mizuki",
    "21miku", "22rin", "23len", "24luka", "25meiko", "26kaito",
]

CHARACTER_COLORS = {
    1: "#33AAEE", 2: "#FFDD44", 3: "#EE6666", 4: "#BBDD22",
    5: "#FFCCAA", 6: "#99CCFF", 7: "#FFAACC", 8: "#99EEDD",
    9: "#FF6699", 10: "#00BBDD", 11: "#FF7722", 12: "#0077DD",
    13: "#FFBB00", 14: "#FF66BB", 15: "#33DD99", 16: "#BB88EE",
    17: "#BB6688", 18: "#8888CC", 19: "#CCAA88", 20: "#DDAACC",
    21: "#33CCBB", 22: "#FFCC11", 23: "#FFEE11", 24: "#FFBBCC",
    25: "#DD4444", 26: "#3366CC",
}


def sanitize_filename(name: str) -> str:
    if not name:
        return "voice"
    return re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip() or "voice"


def _char_display_name(char_row: dict[str, Any] | None, char_id: int) -> tuple[str, str]:
    if not char_row:
        return f"角色 {char_id}", f"角色 {char_id}"
    first = (char_row.get("firstName") or "").strip()
    given = (char_row.get("givenName") or "").strip()
    full = f"{first} {given}".strip() if first and given else (given or first or f"角色 {char_id}")
    short = given or first or full
    return full, short


def resolve_char_asset_name(character_2ds: list[dict[str, Any]], char_id: int, unit: str) -> str:
    best_asset: str | None = None
    best_score: tuple[bool, bool, bool] = (False, False, False)
    for row in character_2ds:
        if row.get("characterType") != "game_character" or row.get("characterId") != char_id:
            continue
        asset_name = (row.get("assetName") or "").strip()
        if not asset_name:
            continue
        is_primary = not asset_name.startswith(("v2_sub_", "sub_", "v2_clb", "clb"))
        is_next_grade = bool(row.get("isNextGrade")) or asset_name.startswith("v2_")
        is_exact_unit = (row.get("unit") or "") == (unit or "")
        score = (is_primary, is_next_grade, is_exact_unit)
        if best_asset is None or score > best_score:
            best_asset = asset_name
            best_score = score
            if score == (True, True, True):
                break
    if best_asset:
        return best_asset
    if 0 < char_id < len(DEFAULT_CHAR_ASSETS):
        return DEFAULT_CHAR_ASSETS[char_id]
    return f"{char_id:02d}char"


def resolve_motion_bundle_candidates(asset_name: str, bundle_exists=None) -> list[str]:
    base = asset_name[3:] if asset_name.startswith("v2_") else asset_name
    primary = f"live2d/motion/{asset_name}_motion_base"
    counterpart = f"live2d/motion/{base}_motion_base" if asset_name.startswith("v2_") else f"live2d/motion/v2_{base}_motion_base"
    candidates = [primary]
    if counterpart != primary:
        candidates.append(counterpart)
    if bundle_exists is not None:
        existing = [c for c in candidates if bundle_exists(c)]
        if existing:
            return existing
    return candidates


def resolve_default_model_bundle(
    char_id: int,
    unit: str,
    asset_name: str,
    bundle_exists=None,
) -> str:
    if char_id >= 21:
        unit_suffix = UNIT_MODEL_SUFFIX.get(unit or "", "normal")
        raw_candidates = [f"live2d/model/{asset_name}_{unit_suffix}"]
        if unit_suffix != "normal" and asset_name.startswith("v2_"):
            raw_candidates.append(f"live2d/model/{asset_name[3:]}_{unit_suffix}")
        raw_candidates.extend([
            f"live2d/model/{asset_name}_normal",
            f"live2d/model/{asset_name}_unit",
        ])
    else:
        raw_candidates = [
            f"live2d/model/{asset_name}_{suffix}"
            for suffix in ("school01", "casual", "normal", "unit")
        ]
    candidates = list(dict.fromkeys(raw_candidates))
    for candidate in candidates:
        if bundle_exists is None or bundle_exists(candidate):
            return candidate
    return candidates[0]


def build_costumes_by_character(
    costume_2ds: list[dict[str, Any]],
    character_2ds: list[dict[str, Any]],
    bundle_exists=None,
) -> dict[int, list[dict[str, Any]]]:
    c2d_by_id = {r["id"]: r for r in character_2ds if "id" in r}
    result: dict[int, list[dict[str, Any]]] = {}
    seen: dict[int, set[str]] = {}

    def _costume_sort_key(row: dict[str, Any]) -> tuple[int, int, int, int, int]:
        c2d = c2d_by_id.get(row.get("character2dId")) or {}
        asset = (row.get("live2dAssetbundleName") or "").strip()
        is_v2 = bool(c2d.get("isNextGrade")) or asset.startswith("v2_")
        is_derived = ("sub_" in asset) or ("clb" in asset) or ("april" in asset)
        return (
            0 if not is_derived else 1,
            0 if is_v2 else 1,
            int(row.get("character2dId") or 0),
            int(row.get("seq") or 0),
            int(row.get("id") or 0),
        )

    for row in sorted(costume_2ds, key=_costume_sort_key):
        c2d = c2d_by_id.get(row.get("character2dId"))
        if not c2d or c2d.get("characterType") != "game_character":
            continue
        char_id = int(c2d.get("characterId") or 0)
        asset = (row.get("live2dAssetbundleName") or "").strip()
        if not char_id or not asset:
            continue
        bundle = f"live2d/model/{asset}"
        if bundle_exists is not None and not bundle_exists(bundle):
            continue
        if bundle in seen.setdefault(char_id, set()):
            continue
        seen[char_id].add(bundle)
        unit = c2d.get("unit") or ""
        unit_label = UNIT_LABELS.get(unit, "")
        label = (row.get("name") or "").strip() or asset
        if unit_label and char_id >= 21:
            label = f"{label} · {unit_label}"
        result.setdefault(char_id, []).append({
            "id": row.get("id"),
            "bundleName": bundle,
            "assetName": asset,
            "label": label,
            "unit": unit,
        })
    return result


def build_catalog(master: dict[str, list[dict[str, Any]]], bundle_exists=None) -> dict[str, Any]:
    system_rows = sorted(master.get("systemLive2ds", []), key=lambda r: r.get("id", 0))
    game_chars = {r["id"]: r for r in master.get("gameCharacters", []) if "id" in r}
    char_2ds = master.get("character2ds", [])
    costume_2ds = master.get("costume2ds", [])

    def make_entry(row: dict[str, Any]) -> dict[str, Any]:
        char_id = int(row.get("characterId") or 0)
        char_row = game_chars.get(char_id)
        full_name, _ = _char_display_name(char_row, char_id)
        unit = (row.get("unit") or "").strip()
        support_type = (char_row or {}).get("supportUnitType", "")
        unit_label = UNIT_LABELS.get(unit, "") if support_type == "full" else ""
        speaker = f"{full_name} ({unit_label})" if unit_label else full_name
        asset_name = resolve_char_asset_name(char_2ds, char_id, unit)
        model_bundle = resolve_default_model_bundle(char_id, unit, asset_name, bundle_exists)
        motion_candidates = resolve_motion_bundle_candidates(asset_name, bundle_exists)
        motion_bundle = motion_candidates[0]
        voice_bundle = f"sound/system_live2d/voice/{row.get('assetbundleName') or ''}"
        return {
            "id": row.get("id"),
            "characterId": char_id,
            "characterName": full_name,
            "unit": unit,
            "unitLabel": unit_label,
            "speakerLabel": speaker,
            "accentColor": CHARACTER_COLORS.get(char_id, "#33AAEE"),
            "serif": row.get("serif") or "",
            "voice": row.get("voice") or "",
            "motion": row.get("motion") or "",
            "expression": row.get("expression") or "",
            "assetbundleName": row.get("assetbundleName") or "",
            "publishedAt": row.get("publishedAt") or 0,
            "closedAt": row.get("closedAt") or 0,
            "specialSeasonId": row.get("specialSeasonId") or 0,
            "modelBundleName": model_bundle,
            "motionBundleName": motion_bundle,
            "motionBundleFallbacks": motion_candidates[1:],
            "voiceBundleName": voice_bundle,
        }

    windows: dict[tuple[int, int], list[dict[str, Any]]] = {}
    for row in system_rows:
        key = (int(row.get("publishedAt") or 0), int(row.get("closedAt") or 0))
        windows.setdefault(key, []).append(row)

    birthday_groups: list[dict[str, Any]] = []
    used_ids: set[int] = set()

    for (pub, cls), bucket in sorted(windows.items(), key=lambda kv: kv[0][0], reverse=True):
        identities = set()
        for row in bucket:
            m = BIRTHDAY_CUE_RE.match(row.get("voice") or "")
            if m:
                identities.add((m.group(1), int(m.group(2)), int(m.group(3))))
        if len(identities) != 1:
            continue
        kind, target, year = next(iter(identities))
        _, short_name = _char_display_name(game_chars.get(target), target)
        suffix = "記念日" if kind == "anniversary" else "誕生日"
        group_key = f"{kind}_{year}_{target:03d}"
        entries = [
            make_entry(r)
            for r in sorted(bucket, key=lambda r: (r.get("characterId", 0), r.get("unit", ""), r.get("id", 0)))
        ]
        for r in bucket:
            used_ids.add(r["id"])
        if entries:
            birthday_groups.append({
                "key": group_key,
                "title": f"{short_name} {year} {suffix}",
                "year": year,
                "targetCharacterId": target,
                "accentColor": CHARACTER_COLORS.get(target, "#33AAEE"),
                "isBirthday": True,
                "publishedAt": pub,
                "closedAt": cls,
                "entries": entries,
            })

    leftover = [r for r in system_rows if r.get("id") not in used_ids]
    grouped_other: dict[tuple[int, int], list[dict[str, Any]]] = {}
    for row in leftover:
        grouped_other.setdefault((int(row.get("specialSeasonId") or 0), int(row.get("characterId") or 0)), []).append(row)

    other_groups: list[dict[str, Any]] = []
    for (season_id, char_id), bucket in sorted(
        grouped_other.items(),
        key=lambda kv: (-max(int(x.get("publishedAt") or 0) for x in kv[1]), kv[0][1]),
    ):
        full_name, _ = _char_display_name(game_chars.get(char_id), char_id)
        season_tag = f"季节活动 #{season_id}" if season_id > 0 else "日常主界面"
        entries = [
            make_entry(r)
            for r in sorted(bucket, key=lambda r: (-int(r.get("publishedAt") or 0), r.get("id", 0)))
        ]
        other_groups.append({
            "key": f"home_{season_id}_{char_id:03d}",
            "title": f"{full_name} · {season_tag}",
            "year": 0,
            "targetCharacterId": char_id,
            "accentColor": CHARACTER_COLORS.get(char_id, "#33AAEE"),
            "isBirthday": False,
            "publishedAt": max(int(x.get("publishedAt") or 0) for x in bucket),
            "closedAt": max(int(x.get("closedAt") or 0) for x in bucket),
            "entries": entries,
        })

    costumes_by_char = build_costumes_by_character(costume_2ds, char_2ds, bundle_exists)

    return {
        "birthdayGroups": birthday_groups,
        "otherGroups": other_groups,
        "costumesByChar": {str(k): v for k, v in costumes_by_char.items()},
    }


def export_group_text(group: dict[str, Any], output_dir: str | Path) -> tuple[Path, Path]:
    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)
    safe = sanitize_filename(group.get("key") or "voice")
    txt_path = out / f"{safe}.txt"
    json_path = out / f"{safe}.json"

    entries = group.get("entries") or []
    lines = [f"# {group.get('title', safe)} ({len(entries)} 条)", ""]
    for e in entries:
        lines.append(f"[{e.get('speakerLabel', '')}] ({e.get('voice', '')})")
        lines.append((e.get("serif") or "").replace("\r\n", "\n"))
        lines.append("")
    txt_path.write_text("\n".join(lines), encoding="utf-8")

    payload = {
        "key": group.get("key"),
        "title": group.get("title"),
        "count": len(entries),
        "voices": [
            {
                "systemLive2dId": e.get("id"),
                "characterId": e.get("characterId"),
                "characterName": e.get("characterName"),
                "unit": e.get("unit"),
                "unitLabel": e.get("unitLabel"),
                "text": e.get("serif"),
                "assetbundleName": e.get("assetbundleName"),
                "cue": e.get("voice"),
                "motion": e.get("motion"),
                "expression": e.get("expression"),
                "modelBundle": e.get("modelBundleName"),
                "motionBundle": e.get("motionBundleName"),
                "voiceBundle": e.get("voiceBundleName"),
            }
            for e in entries
        ],
    }
    json_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return txt_path, json_path
