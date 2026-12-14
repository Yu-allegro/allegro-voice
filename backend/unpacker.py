"""Unpack PJSK Live2D models, AnimationClip motions/expressions, CRI ACB voices, and backgrounds."""
from __future__ import annotations

import io
import json
import math
import os
import re
import struct
import threading
import uuid
import wave
from pathlib import Path
from typing import Any

import cridecoder
import unity_rs

from pjsk_crypto import deobfuscate_bundle

UNITY_VERSION = "2022.3.62f2"
_LOCKS_GUARD = threading.Lock()
_PATH_LOCKS: dict[str, threading.Lock] = {}
_PARAM_HINTS = (b"ParamAngleX\x00", b"ParamEyeLOpen\x00", b"ParamMouthOpenY\x00", b"ParamBodyAngleX\x00")
_PART_HINTS = (b"PartHead\x00", b"PartCore\x00", b"PartBody\x00", b"PartArm")
_FALLBACK_IDLE_PRIORITY = ("w-normal01-pose", "w-normal01-nod", "w-normal-pose01", "w-normal-nod01", "w-normal01-idle", "w-normal-idle01")
_PCM_FMT = {1: ("B", 128.0, 128.0), 2: ("h", 32768.0, 0.0), 4: ("i", 2147483648.0, 0.0)}


def _path_lock(target: Path) -> threading.Lock:
    key = str(target.resolve())
    with _LOCKS_GUARD:
        return _PATH_LOCKS.setdefault(key, threading.Lock())


def _write_bytes_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")
    try:
        tmp.write_bytes(data)
        tmp.replace(path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def _scan_id_table(buf: bytes, tbl: tuple[int, ...], slot: int, hints: tuple[bytes, ...], count: int) -> list[str]:
    def is_ascii(off: int) -> bool:
        if count <= 0 or off <= 0 or off + count * 64 > len(buf):
            return False
        return all((raw := buf[off + i * 64 : off + (i + 1) * 64].split(b"\x00", 1)[0]) and all(32 <= b < 127 for b in raw) for i in range(min(count, 8)))

    def read_at(off: int) -> list[str]:
        return [buf[off + i * 64 : off + (i + 1) * 64].split(b"\x00", 1)[0].decode("ascii", "ignore") for i in range(count) if off + (i + 1) * 64 <= len(buf)]

    if len(tbl) > slot and is_ascii(tbl[slot]):
        return read_at(tbl[slot])
    for hint in hints:
        if (idx := buf.find(hint)) == -1:
            continue
        for val in tbl:
            if val <= idx < val + count * 64 and (idx - val) % 64 == 0 and is_ascii(val):
                return read_at(val)
    return []


def parse_moc3_ids(moc: bytes) -> tuple[list[str], list[str]]:
    if len(moc) < 256 or moc[:4] != b"MOC3":
        raise ValueError("Invalid .moc3 header")
    endian = ">" if moc[5] else "<"
    tbl = struct.unpack_from(endian + "160I", moc, 64)
    if tbl[0] + 24 > len(moc):
        raise ValueError("Invalid .moc3 count info offset")
    part_cnt = struct.unpack_from(endian + "I", moc, tbl[0])[0]
    param_cnt = struct.unpack_from(endian + "I", moc, tbl[0] + 20)[0]
    return _scan_id_table(moc, tbl, 50, _PARAM_HINTS, param_cnt), _scan_id_table(moc, tbl, 3, _PART_HINTS, part_cnt)


def _open_bundle(bundle_bytes: bytes, name: str) -> unity_rs.UnityRs:
    return unity_rs.UnityRs.from_bytes(deobfuscate_bundle(bundle_bytes), name=name, unity_version=UNITY_VERSION)


def _rs_targets(targets: dict[str, list[str]]) -> unity_rs.CubismMotionTargets:
    return unity_rs.CubismMotionTargets(parameters=targets.get("parameters") or [], parts=targets.get("parts") or [])


def _is_valid_motion(path: Path) -> bool:
    return path.exists() and path.stat().st_size > 20


def unpack_live2d_model(bundle_bytes: bytes, bundle_name: str, out_dir: str | Path) -> dict[str, Any]:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    with _path_lock(out):
        model_json_path, targets_path, clips_dir = out / "model.model3.json", out / "targets.json", out / "clips"
        if model_json_path.exists() and targets_path.exists():
            return {
                "model3": str(model_json_path),
                "targets": json.loads(targets_path.read_text(encoding="utf-8")),
                "embeddedClips": sorted(p.stem for p in clips_dir.glob("*.motion3.json")) if clips_dir.is_dir() else [],
            }

        u = _open_bundle(bundle_bytes, bundle_name)
        moc_bytes: bytes | None = None
        physics_bytes: bytes | None = None
        orig_model3: dict[str, Any] | None = None
        texture_files: list[str] = []
        clips: list[Any] = []
        tex_dir = out / "textures"
        tex_dir.mkdir(parents=True, exist_ok=True)
        clips_dir.mkdir(parents=True, exist_ok=True)

        for obj in u.objects():
            if obj.class_id == 49:
                lname, lcont = (obj.name or "").lower(), (obj.container or "").lower()
                data = u.read_text(obj.file_index, obj.path_id)
                if lname.endswith(".moc3") or ".moc3." in lcont:
                    moc_bytes = data
                elif "physics3" in lname or "physics3" in lcont:
                    physics_bytes = data
                elif "model3" in lname or "model3" in lcont:
                    try:
                        orig_model3 = json.loads(data.decode("utf-8"))
                    except Exception:
                        orig_model3 = None
            elif obj.class_id == 28:
                fname = f"{obj.name or 'texture'}.png"
                _write_bytes_atomic(tex_dir / fname, u.read_texture(obj.file_index, obj.path_id).encode("png"))
                texture_files.append(f"textures/{fname}")
            elif obj.class_id == 74:
                clips.append(obj)

        if not moc_bytes:
            raise ValueError(f"模型资源缺少 .moc3 数据：{bundle_name}")

        _write_bytes_atomic(out / "model.moc3", moc_bytes)
        params, parts = parse_moc3_ids(moc_bytes)
        targets = {"parameters": params, "parts": parts}
        texture_files.sort(key=lambda fn: (int(m.group(1)) if (m := re.search(r"texture_(\d+)", fn.lower())) else 9999, fn.lower()))
        file_refs: dict[str, Any] = {"Moc": "model.moc3", "Textures": texture_files}
        if physics_bytes:
            _write_bytes_atomic(out / "model.physics3.json", physics_bytes)
            file_refs["Physics"] = "model.physics3.json"

        groups = (orig_model3 or {}).get("Groups")
        if not isinstance(groups, list) or not groups:
            groups = [
                {"Target": "Parameter", "Name": "EyeBlink", "Ids": [p for p in ("ParamEyeLOpen", "ParamEyeROpen") if p in params]},
                {"Target": "Parameter", "Name": "LipSync", "Ids": [p for p in ("ParamMouthOpenY",) if p in params]},
            ]

        rs_targets = _rs_targets(targets)
        embedded_names: list[str] = []
        for clip_obj in clips:
            try:
                cm = u.read_cubism_clip_motion(clip_obj.file_index, clip_obj.path_id, targets=rs_targets)
                if stem := Path(clip_obj.name or cm.name).stem.lower():
                    _write_bytes_atomic(clips_dir / f"{stem}.motion3.json", cm.json)
                    embedded_names.append(stem)
            except Exception:
                continue

        _write_bytes_atomic(targets_path, json.dumps(targets).encode("utf-8"))
        _write_bytes_atomic(model_json_path, json.dumps({"Version": 3, "FileReferences": file_refs, "Groups": groups}, ensure_ascii=False, indent=2).encode("utf-8"))
        return {"model3": str(model_json_path), "targets": targets, "embeddedClips": sorted(set(embedded_names))}


def _find_clip_object(objs: list[Any], clip_name: str):
    wanted = clip_name.strip().lower()
    if not wanted:
        return None
    exact = stem_match = None
    for obj in objs:
        if obj.class_id != 74:
            continue
        oname, cname = (obj.name or "").strip().lower(), Path(obj.container or "").stem.lower()
        if oname == wanted:
            return obj
        if cname == wanted and exact is None:
            exact = obj
        if (oname.endswith(wanted) or cname.endswith(wanted)) and stem_match is None:
            stem_match = obj
    return exact or stem_match


def unpack_motion_clips_batch(bundle_bytes: bytes, bundle_name: str, clip_requests: list[tuple[str, dict[str, list[str]], str | Path]]) -> set[str]:
    resolved: set[str] = set()
    pending: list[tuple[str, dict[str, list[str]], Path]] = []
    for clip_name, targets, raw_out in clip_requests:
        if not clip_name:
            continue
        out = Path(raw_out)
        (resolved.add(str(out)) if _is_valid_motion(out) else pending.append((clip_name, targets, out)))
    if not pending:
        return resolved

    u = _open_bundle(bundle_bytes, bundle_name)
    objs = list(u.objects())
    for clip_name, targets, out in pending:
        with _path_lock(out):
            if _is_valid_motion(out):
                resolved.add(str(out))
            elif (clip_obj := _find_clip_object(objs, clip_name)) is not None:
                cm = u.read_cubism_clip_motion(clip_obj.file_index, clip_obj.path_id, targets=_rs_targets(targets))
                _write_bytes_atomic(out, cm.json)
                resolved.add(str(out))
    return resolved


def unpack_motion_clip(bundle_bytes: bytes, bundle_name: str, clip_name: str, targets: dict[str, list[str]], out_path: str | Path) -> Path | None:
    if not clip_name:
        return None
    return Path(out_path) if unpack_motion_clips_batch(bundle_bytes, bundle_name, [(clip_name, targets, out_path)]) else None


def unpack_fallback_idle_clip(bundle_bytes: bytes, bundle_name: str, targets: dict[str, list[str]], out_path: str | Path) -> Path | None:
    out = Path(out_path)
    with _path_lock(out):
        if _is_valid_motion(out):
            return out
        u = _open_bundle(bundle_bytes, bundle_name)
        body_clips = [o for o in u.objects() if o.class_id == 74 and not (o.name or "").strip().lower().startswith("face_")]
        if not body_clips:
            return None
        by_name = {(o.name or "").strip().lower(): o for o in body_clips}
        chosen = (
            next((by_name[p] for p in _FALLBACK_IDLE_PRIORITY if p in by_name), None)
            or next((o for o in body_clips if "idle" in (o.name or "").lower()), None)
            or next((o for o in body_clips if (o.name or "").strip().lower().startswith("w-normal")), None)
            or body_clips[0]
        )
        cm = u.read_cubism_clip_motion(chosen.file_index, chosen.path_id, targets=_rs_targets(targets))
        _write_bytes_atomic(out, cm.json)
        return out


def compute_wav_lipsync(wav_bytes: bytes, fps: int = 60) -> dict[str, Any]:
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels, sampwidth, framerate, nframes = wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.getnframes()
        raw = wf.readframes(nframes)
    if framerate <= 0 or nframes <= 0:
        return {"fps": fps, "durationSec": 0.0, "rms": [0.0]}

    duration_sec = nframes / float(framerate)
    if not (fmt_info := _PCM_FMT.get(sampwidth)):
        return {"fps": fps, "durationSec": duration_sec, "rms": [0.0]}

    fmt_char, scale, offset = fmt_info
    total_samples = nframes * channels
    vals = struct.unpack(f"<{total_samples}{fmt_char}", raw[: total_samples * sampwidth])
    if channels > 1:
        denom = channels * scale
        mono = [sum(vals[i : i + channels]) / denom - (offset / scale if offset else 0.0) for i in range(0, total_samples, channels)]
    else:
        mono = [(v - offset) / scale for v in vals] if offset else [v / scale for v in vals]

    total_frames, spf = max(1, int(math.ceil(duration_sec * fps))), framerate / float(fps)
    env: list[float] = []
    smoothed = 0.0
    for f in range(total_frames):
        s0 = int(f * spf)
        chunk = mono[s0 : min(len(mono), max(s0 + 1, int((f + 1) * spf)))]
        rms = math.sqrt(sum(x * x for x in chunk) / len(chunk)) if chunk else 0.0
        level = max(0.0, min(1.0, (rms - 0.012) * 4.2))
        smoothed += (level - smoothed) * (0.58 if level > smoothed else 0.34)
        env.append(round(smoothed, 4))
    return {"fps": fps, "durationSec": round(duration_sec, 6), "rms": env}


def _match_acb_track(tracks: list[dict[str, Any]], cue_name: str) -> dict[str, Any]:
    wanted = (cue_name or "").strip().lower()
    for t in tracks:
        if (t.get("name") or "").strip().lower() == wanted:
            return t
    if wanted:
        for t in tracks:
            if wanted in (tn := (t.get("name") or "").strip().lower()) or tn in wanted:
                return t
    return tracks[0]


def unpack_voice_cues_batch(bundle_bytes: bytes, bundle_name: str, cue_targets: list[tuple[str, str | Path, str | Path]]) -> dict[str, dict[str, Any]]:
    results: dict[str, dict[str, Any]] = {}
    pending: list[tuple[str, Path, Path]] = []
    for cue_name, raw_wav, raw_lip in cue_targets:
        wav_path, lip_path = Path(raw_wav), Path(raw_lip)
        with _path_lock(wav_path):
            if wav_path.exists() and lip_path.exists():
                results[cue_name] = {"wav": str(wav_path), "lipSync": json.loads(lip_path.read_text(encoding="utf-8"))}
            else:
                pending.append((cue_name, wav_path, lip_path))
    if not pending:
        return results

    u = _open_bundle(bundle_bytes, bundle_name)
    raw_acb = next(
        (u.read_text(o.file_index, o.path_id) for o in u.objects() if o.class_id == 49 and (".acb" in (o.name or "").lower() or ".acb" in (o.container or "").lower())),
        None,
    )
    if not raw_acb:
        raise ValueError(f"语音资源缺少音频轨道：{bundle_name}")
    tracks = cridecoder.decode_acb_to_wav_bytes(raw_acb)
    if not tracks:
        raise ValueError(f"未能从语音资源解码音频：{bundle_name}")

    for cue_name, wav_path, lip_path in pending:
        with _path_lock(wav_path):
            if wav_path.exists() and lip_path.exists():
                results[cue_name] = {"wav": str(wav_path), "lipSync": json.loads(lip_path.read_text(encoding="utf-8"))}
                continue
            wav_bytes = _match_acb_track(tracks, cue_name)["data"]
            lip = compute_wav_lipsync(wav_bytes, fps=60)
            _write_bytes_atomic(wav_path, wav_bytes)
            _write_bytes_atomic(lip_path, json.dumps(lip).encode("utf-8"))
            results[cue_name] = {"wav": str(wav_path), "lipSync": lip}
    return results


def unpack_voice_cue(bundle_bytes: bytes, bundle_name: str, cue_name: str, out_wav: str | Path, out_lipsync: str | Path) -> dict[str, Any]:
    return unpack_voice_cues_batch(bundle_bytes, bundle_name, [(cue_name, out_wav, out_lipsync)])[cue_name]


def unpack_background_texture(bundle_bytes: bytes, bundle_name: str, out_png: str | Path) -> Path:
    out = Path(out_png)
    with _path_lock(out):
        if out.exists() and out.stat().st_size > 100:
            return out
        u = _open_bundle(bundle_bytes, bundle_name)
        candidates: list[tuple[int, int, Any]] = []
        for obj in u.objects():
            if obj.class_id != 28:
                continue
            tex = u.read_texture(obj.file_index, obj.path_id)
            name_lower = Path(obj.name or "").stem.lower()
            prio = 2 if name_lower in ("bg_area_1", "bg_area_small_1", "area1") else (1 if tex.width >= 256 and tex.height >= 256 else 0)
            candidates.append((prio, tex.width * tex.height, tex))
        if not candidates:
            raise ValueError(f"背景资源缺少图片贴图：{bundle_name}")
        candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
        _write_bytes_atomic(out, candidates[0][2].encode("png"))
        return out
