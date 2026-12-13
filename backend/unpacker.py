"""Unpack PJSK Live2D models, AnimationClip motions/expressions, CRI ACB voices, and backgrounds."""
from __future__ import annotations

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
_UNPACK_LOCKS_GUARD = threading.Lock()
_UNPACK_LOCKS: dict[str, threading.Lock] = {}


def _path_lock(target: Path) -> threading.Lock:
    key = str(target.resolve())
    with _UNPACK_LOCKS_GUARD:
        lock = _UNPACK_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _UNPACK_LOCKS[key] = lock
        return lock


def _write_bytes_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")
    try:
        tmp.write_bytes(data)
        tmp.replace(path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise

# Standard Cubism parameter/part ID hints for fallback MOC3 scanning
_PARAM_HINTS = (b"ParamAngleX\x00", b"ParamEyeLOpen\x00", b"ParamMouthOpenY\x00", b"ParamBodyAngleX\x00")
_PART_HINTS = (b"PartHead\x00", b"PartCore\x00", b"PartBody\x00", b"PartArm")


def _read_fixed64_ascii(buf: bytes, offset: int, count: int) -> list[str]:
    items: list[str] = []
    for i in range(count):
        start = offset + i * 64
        chunk = buf[start: start + 64]
        if len(chunk) < 64:
            break
        items.append(chunk.split(b"\x00", 1)[0].decode("ascii", "ignore"))
    return items


def _looks_like_ascii_id_table(buf: bytes, offset: int, count: int) -> bool:
    if count <= 0 or offset <= 0 or offset + count * 64 > len(buf):
        return False
    valid = 0
    for i in range(min(count, 8)):
        raw = buf[offset + i * 64: offset + (i + 1) * 64].split(b"\x00", 1)[0]
        if not raw or not all(32 <= b < 127 for b in raw):
            return False
        valid += 1
    return valid == min(count, 8)


def parse_moc3_ids(moc: bytes) -> tuple[list[str], list[str]]:
    """Extract parameter and part IDs from a Cubism 3/4/5 .moc3 binary.

    Verified against real PJSK .moc3 assets: flat SectionOffsetTable starts at byte 64.
    """
    if len(moc) < 256 or moc[:4] != b"MOC3":
        raise ValueError("Invalid .moc3 header")
    endian = ">" if moc[5] else "<"
    tbl = struct.unpack_from(endian + "160I", moc, 64)
    count_off = tbl[0]
    if count_off + 24 > len(moc):
        raise ValueError("Invalid .moc3 count info offset")

    part_cnt = struct.unpack_from(endian + "I", moc, count_off)[0]
    param_cnt = struct.unpack_from(endian + "I", moc, count_off + 20)[0]

    # Fast path for standard Cubism 3/4/5 flat table layout: parts at tbl[3], params at tbl[50]
    parts: list[str] = []
    if _looks_like_ascii_id_table(moc, tbl[3], part_cnt):
        parts = _read_fixed64_ascii(moc, tbl[3], part_cnt)
    else:
        for hint in _PART_HINTS:
            idx = moc.find(hint)
            if idx != -1:
                for val in tbl:
                    if val <= idx < val + part_cnt * 64 and (idx - val) % 64 == 0 and _looks_like_ascii_id_table(moc, val, part_cnt):
                        parts = _read_fixed64_ascii(moc, val, part_cnt)
                        break
            if parts:
                break

    params: list[str] = []
    if len(tbl) > 50 and _looks_like_ascii_id_table(moc, tbl[50], param_cnt):
        params = _read_fixed64_ascii(moc, tbl[50], param_cnt)
    else:
        for hint in _PARAM_HINTS:
            idx = moc.find(hint)
            if idx != -1:
                for val in tbl:
                    if val <= idx < val + param_cnt * 64 and (idx - val) % 64 == 0 and _looks_like_ascii_id_table(moc, val, param_cnt):
                        params = _read_fixed64_ascii(moc, val, param_cnt)
                        break
            if params:
                break

    return params, parts


def _open_bundle(bundle_bytes: bytes, name: str) -> unity_rs.UnityRs:
    plain = deobfuscate_bundle(bundle_bytes)
    return unity_rs.UnityRs.from_bytes(plain, name=name, unity_version=UNITY_VERSION)


def _normalize_stem(name: str) -> str:
    return Path(name).stem.lower()


def _tex_index_key(filename: str) -> tuple[int, str]:
    m = re.search(r"texture_(\d+)", filename.lower())
    return (int(m.group(1)) if m else 9999, filename.lower())


def unpack_live2d_model(bundle_bytes: bytes, bundle_name: str, out_dir: str | Path) -> dict[str, Any]:
    """Unpack .moc3, textures, physics3.json, normalized model3.json, targets.json, and embedded clips."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    with _path_lock(out):
        model_json_path = out / "model.model3.json"
        targets_path = out / "targets.json"
        if model_json_path.exists() and targets_path.exists():
            targets = json.loads(targets_path.read_text(encoding="utf-8"))
            return {
                "model3": str(model_json_path),
                "targets": targets,
                "embeddedClips": sorted(p.stem for p in (out / "clips").glob("*.motion3.json")) if (out / "clips").is_dir() else [],
            }

        u = _open_bundle(bundle_bytes, bundle_name)
        moc_bytes: bytes | None = None
        physics_bytes: bytes | None = None
        orig_model3: dict[str, Any] | None = None
        texture_files: list[str] = []
        clips: list[Any] = []

        tex_dir = out / "textures"
        tex_dir.mkdir(parents=True, exist_ok=True)
        clips_dir = out / "clips"
        clips_dir.mkdir(parents=True, exist_ok=True)

        for obj in u.objects():
            if obj.class_id == 49:  # TextAsset
                lower_name = (obj.name or "").lower()
                lower_cont = (obj.container or "").lower()
                data = u.read_text(obj.file_index, obj.path_id)
                if lower_name.endswith(".moc3") or ".moc3." in lower_cont:
                    moc_bytes = data
                elif "physics3" in lower_name or "physics3" in lower_cont:
                    physics_bytes = data
                elif "model3" in lower_name or "model3" in lower_cont:
                    try:
                        orig_model3 = json.loads(data.decode("utf-8"))
                    except Exception:
                        orig_model3 = None
            elif obj.class_id == 28:  # Texture2D
                tex = u.read_texture(obj.file_index, obj.path_id)
                fname = f"{obj.name or 'texture'}.png"
                _write_bytes_atomic(tex_dir / fname, tex.encode("png"))
                texture_files.append(f"textures/{fname}")
            elif obj.class_id == 74:  # AnimationClip
                clips.append(obj)

        if not moc_bytes:
            raise ValueError(f"模型资源缺少 .moc3 数据：{bundle_name}")

        _write_bytes_atomic(out / "model.moc3", moc_bytes)
        params, parts = parse_moc3_ids(moc_bytes)
        targets = {"parameters": params, "parts": parts}

        texture_files.sort(key=_tex_index_key)
        file_refs: dict[str, Any] = {
            "Moc": "model.moc3",
            "Textures": texture_files,
        }
        if physics_bytes:
            _write_bytes_atomic(out / "model.physics3.json", physics_bytes)
            file_refs["Physics"] = "model.physics3.json"

        eye_ids = [p for p in ("ParamEyeLOpen", "ParamEyeROpen") if p in params]
        mouth_ids = [p for p in ("ParamMouthOpenY",) if p in params]
        groups = []
        if orig_model3 and isinstance(orig_model3.get("Groups"), list) and orig_model3["Groups"]:
            groups = orig_model3["Groups"]
        else:
            groups.append({"Target": "Parameter", "Name": "EyeBlink", "Ids": eye_ids})
            groups.append({"Target": "Parameter", "Name": "LipSync", "Ids": mouth_ids})

        rs_targets = unity_rs.CubismMotionTargets(parameters=params, parts=parts)
        embedded_names: list[str] = []
        for clip_obj in clips:
            try:
                cm = u.read_cubism_clip_motion(clip_obj.file_index, clip_obj.path_id, targets=rs_targets)
                stem = _normalize_stem(clip_obj.name or cm.name)
                if stem:
                    _write_bytes_atomic(clips_dir / f"{stem}.motion3.json", cm.json)
                    embedded_names.append(stem)
            except Exception:
                continue

        normalized_model3 = {
            "Version": 3,
            "FileReferences": file_refs,
            "Groups": groups,
        }
        # Commit index files last so concurrent readers never observe partially unpacked assets.
        _write_bytes_atomic(targets_path, json.dumps(targets).encode("utf-8"))
        _write_bytes_atomic(model_json_path, json.dumps(normalized_model3, ensure_ascii=False, indent=2).encode("utf-8"))

        return {
            "model3": str(model_json_path),
            "targets": targets,
            "embeddedClips": sorted(set(embedded_names)),
        }


def _find_clip_object(objs: list[Any], clip_name: str):
    wanted = clip_name.strip().lower()
    if not wanted:
        return None
    exact = None
    stem_match = None
    for obj in objs:
        if obj.class_id != 74:
            continue
        oname = (obj.name or "").strip().lower()
        cname = Path(obj.container or "").stem.lower()
        if oname == wanted:
            return obj
        if cname == wanted and exact is None:
            exact = obj
        if (oname.endswith(wanted) or cname.endswith(wanted)) and stem_match is None:
            stem_match = obj
    return exact or stem_match


def unpack_motion_clip(
    bundle_bytes: bytes,
    bundle_name: str,
    clip_name: str,
    targets: dict[str, list[str]],
    out_path: str | Path,
) -> Path | None:
    """Extract a specific AnimationClip (body motion or facial expression) to .motion3.json."""
    out = Path(out_path)
    if not clip_name:
        return None
    with _path_lock(out):
        if out.exists() and out.stat().st_size > 20:
            return out

        u = _open_bundle(bundle_bytes, bundle_name)
        objs = list(u.objects())
        clip_obj = _find_clip_object(objs, clip_name)
        if clip_obj is None:
            return None

        rs_targets = unity_rs.CubismMotionTargets(
            parameters=targets.get("parameters") or [],
            parts=targets.get("parts") or [],
        )
        cm = u.read_cubism_clip_motion(clip_obj.file_index, clip_obj.path_id, targets=rs_targets)
        _write_bytes_atomic(out, cm.json)
        return out


def unpack_motion_clips_batch(
    bundle_bytes: bytes,
    bundle_name: str,
    clip_requests: list[tuple[str, dict[str, list[str]], str | Path]],
) -> set[str]:
    """Extract multiple AnimationClips from one motion bundle in a single UnityFS parse."""
    resolved: set[str] = set()
    pending: list[tuple[str, dict[str, list[str]], Path]] = []
    for clip_name, targets, raw_out in clip_requests:
        if not clip_name:
            continue
        out = Path(raw_out)
        if out.exists() and out.stat().st_size > 20:
            resolved.add(str(out))
        else:
            pending.append((clip_name, targets, out))

    if not pending:
        return resolved

    u = _open_bundle(bundle_bytes, bundle_name)
    objs = list(u.objects())
    for clip_name, targets, out in pending:
        with _path_lock(out):
            if out.exists() and out.stat().st_size > 20:
                resolved.add(str(out))
                continue
            clip_obj = _find_clip_object(objs, clip_name)
            if clip_obj is None:
                continue
            rs_targets = unity_rs.CubismMotionTargets(
                parameters=targets.get("parameters") or [],
                parts=targets.get("parts") or [],
            )
            cm = u.read_cubism_clip_motion(clip_obj.file_index, clip_obj.path_id, targets=rs_targets)
            _write_bytes_atomic(out, cm.json)
            resolved.add(str(out))
    return resolved


_FALLBACK_IDLE_PRIORITY = (
    "w-normal01-pose",
    "w-normal01-nod",
    "w-normal-pose01",
    "w-normal-nod01",
    "w-normal01-idle",
    "w-normal-idle01",
)


def unpack_fallback_idle_clip(
    bundle_bytes: bytes,
    bundle_name: str,
    targets: dict[str, list[str]],
    out_path: str | Path,
) -> Path | None:
    """Extract a natural standing/normal body clip as a safety net against raw .moc3 A-pose."""
    out = Path(out_path)
    with _path_lock(out):
        if out.exists() and out.stat().st_size > 20:
            return out

        u = _open_bundle(bundle_bytes, bundle_name)
        body_clips = [
            obj for obj in u.objects()
            if obj.class_id == 74 and not (obj.name or "").strip().lower().startswith("face_")
        ]
        if not body_clips:
            return None

        by_name = {(obj.name or "").strip().lower(): obj for obj in body_clips}
        chosen = None
        for preferred in _FALLBACK_IDLE_PRIORITY:
            if preferred in by_name:
                chosen = by_name[preferred]
                break
        if chosen is None:
            chosen = next((o for o in body_clips if "idle" in (o.name or "").lower()), None)
        if chosen is None:
            chosen = next((o for o in body_clips if (o.name or "").strip().lower().startswith("w-normal")), None)
        if chosen is None:
            chosen = body_clips[0]

        rs_targets = unity_rs.CubismMotionTargets(
            parameters=targets.get("parameters") or [],
            parts=targets.get("parts") or [],
        )
        cm = u.read_cubism_clip_motion(chosen.file_index, chosen.path_id, targets=rs_targets)
        _write_bytes_atomic(out, cm.json)
        return out


def compute_wav_lipsync(wav_bytes: bytes, fps: int = 60) -> dict[str, Any]:
    """Compute exact duration and smoothed 60fps RMS mouth-open curve [0..1] from WAV bytes."""
    import io

    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        framerate = wf.getframerate()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)

    if framerate <= 0 or nframes <= 0:
        return {"fps": fps, "durationSec": 0.0, "rms": [0.0]}

    duration_sec = nframes / float(framerate)
    total_samples = nframes * channels

    # Convert to normalized mono float samples [-1.0, 1.0]
    if sampwidth == 2:
        ints = struct.unpack(f"<{total_samples}h", raw[: total_samples * 2])
        mono = (
            [sum(ints[i: i + channels]) / (channels * 32768.0) for i in range(0, len(ints), channels)]
            if channels > 1
            else [v / 32768.0 for v in ints]
        )
    elif sampwidth == 1:
        u8 = raw[:total_samples]
        mono = [
            sum((b - 128) / 128.0 for b in u8[i: i + channels]) / channels
            for i in range(0, len(u8), channels)
        ]
    elif sampwidth == 4:
        ints = struct.unpack(f"<{total_samples}i", raw[: total_samples * 4])
        mono = [
            sum(ints[i: i + channels]) / (channels * 2147483648.0)
            for i in range(0, len(ints), channels)
        ]
    else:
        return {"fps": fps, "durationSec": duration_sec, "rms": [0.0]}

    total_frames = max(1, int(math.ceil(duration_sec * fps)))
    samples_per_frame = framerate / float(fps)
    env: list[float] = []
    smoothed = 0.0
    noise_floor = 0.012
    gain = 4.2

    for f in range(total_frames):
        s0 = int(f * samples_per_frame)
        s1 = min(len(mono), max(s0 + 1, int((f + 1) * samples_per_frame)))
        chunk = mono[s0:s1]
        if chunk:
            rms = math.sqrt(sum(x * x for x in chunk) / len(chunk))
        else:
            rms = 0.0
        level = max(0.0, min(1.0, (rms - noise_floor) * gain))
        # Fast attack, slightly softer release (matches Live2D CubismAudioMouthInput feel)
        alpha = 0.58 if level > smoothed else 0.34
        smoothed = smoothed + (level - smoothed) * alpha
        env.append(round(smoothed, 4))

    return {
        "fps": fps,
        "durationSec": round(duration_sec, 6),
        "rms": env,
    }


def _match_acb_track(tracks: list[dict[str, Any]], cue_name: str) -> dict[str, Any]:
    wanted = (cue_name or "").strip().lower()
    for t in tracks:
        if (t.get("name") or "").strip().lower() == wanted:
            return t
    if wanted:
        for t in tracks:
            tname = (t.get("name") or "").strip().lower()
            if wanted in tname or tname in wanted:
                return t
    return tracks[0]


def _extract_acb_tracks(bundle_bytes: bytes, bundle_name: str) -> list[dict[str, Any]]:
    u = _open_bundle(bundle_bytes, bundle_name)
    raw_acb: bytes | None = None
    for obj in u.objects():
        if obj.class_id == 49 and (
            ".acb" in (obj.name or "").lower() or ".acb" in (obj.container or "").lower()
        ):
            raw_acb = u.read_text(obj.file_index, obj.path_id)
            break

    if not raw_acb:
        raise ValueError(f"语音资源缺少音频轨道：{bundle_name}")

    tracks = cridecoder.decode_acb_to_wav_bytes(raw_acb)
    if not tracks:
        raise ValueError(f"未能从语音资源解码音频：{bundle_name}")
    return tracks


def unpack_voice_cue(
    bundle_bytes: bytes,
    bundle_name: str,
    cue_name: str,
    out_wav: str | Path,
    out_lipsync: str | Path,
) -> dict[str, Any]:
    """Decode matching cue from CRI ACB inside voice bundle to WAV + 60fps lip-sync JSON."""
    wav_path = Path(out_wav)
    lip_path = Path(out_lipsync)
    with _path_lock(wav_path):
        if wav_path.exists() and lip_path.exists():
            lip = json.loads(lip_path.read_text(encoding="utf-8"))
            return {"wav": str(wav_path), "lipSync": lip}

        tracks = _extract_acb_tracks(bundle_bytes, bundle_name)
        matched = _match_acb_track(tracks, cue_name)
        wav_bytes = matched["data"]
        lip = compute_wav_lipsync(wav_bytes, fps=60)
        _write_bytes_atomic(wav_path, wav_bytes)
        _write_bytes_atomic(lip_path, json.dumps(lip).encode("utf-8"))
        return {"wav": str(wav_path), "lipSync": lip}


def unpack_voice_cues_batch(
    bundle_bytes: bytes,
    bundle_name: str,
    cue_targets: list[tuple[str, str | Path, str | Path]],
) -> dict[str, dict[str, Any]]:
    """Decode multiple cues from a single CRI ACB voice bundle without re-decoding."""
    results: dict[str, dict[str, Any]] = {}
    pending: list[tuple[str, Path, Path]] = []
    for cue_name, raw_wav, raw_lip in cue_targets:
        wav_path = Path(raw_wav)
        lip_path = Path(raw_lip)
        with _path_lock(wav_path):
            if wav_path.exists() and lip_path.exists():
                lip = json.loads(lip_path.read_text(encoding="utf-8"))
                results[cue_name] = {"wav": str(wav_path), "lipSync": lip}
            else:
                pending.append((cue_name, wav_path, lip_path))

    if not pending:
        return results

    tracks = _extract_acb_tracks(bundle_bytes, bundle_name)
    for cue_name, wav_path, lip_path in pending:
        with _path_lock(wav_path):
            if wav_path.exists() and lip_path.exists():
                lip = json.loads(lip_path.read_text(encoding="utf-8"))
                results[cue_name] = {"wav": str(wav_path), "lipSync": lip}
                continue
            matched = _match_acb_track(tracks, cue_name)
            wav_bytes = matched["data"]
            lip = compute_wav_lipsync(wav_bytes, fps=60)
            _write_bytes_atomic(wav_path, wav_bytes)
            _write_bytes_atomic(lip_path, json.dumps(lip).encode("utf-8"))
            results[cue_name] = {"wav": str(wav_path), "lipSync": lip}
    return results


def unpack_background_texture(bundle_bytes: bytes, bundle_name: str, out_png: str | Path) -> Path:
    """Extract Shibuya/area background Texture2D to PNG."""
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
            priority = 2 if name_lower in ("bg_area_1", "bg_area_small_1", "area1") else (1 if tex.width >= 256 and tex.height >= 256 else 0)
            candidates.append((priority, tex.width * tex.height, tex))

        if not candidates:
            raise ValueError(f"背景资源缺少图片贴图：{bundle_name}")

        candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
        best_tex = candidates[0][2]
        _write_bytes_atomic(out, best_tex.encode("png"))
        return out
