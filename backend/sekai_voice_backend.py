"""Local HTTP loopback API server for Allegro Voice desktop app."""
from __future__ import annotations

import argparse
import atexit
import hashlib
import json
import mimetypes
import os
import secrets
import sys
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from catalog import build_catalog, export_group_text, sanitize_filename  # noqa: E402
from exporter import ExportManager, probe_ffmpeg  # noqa: E402
from sources import SourceManager  # noqa: E402
from unpacker import (  # noqa: E402
    _write_bytes_atomic,
    unpack_background_texture,
    unpack_fallback_idle_clip,
    unpack_live2d_model,
    unpack_motion_clip,
    unpack_motion_clips_batch,
    unpack_voice_cue,
    unpack_voice_cues_batch,
)

EXTRA_MIME = {
    ".json": "application/json; charset=utf-8",
    ".moc3": "application/octet-stream",
    ".png": "image/png",
    ".wav": "audio/wav",
}

ALLOWED_ORIGINS = {
    "app://local",
    "http://localhost:5178",
    "http://127.0.0.1:5178",
}


class BadRequestError(ValueError):
    """Client sent malformed request parameters or body."""


class VoiceAppState:
    def __init__(
        self,
        cache_dir: Path,
        local_server_dir: Path | None,
        token: str,
        ffmpeg_path: str | None = None,
    ):
        self.token = token
        self.cache_dir = cache_dir
        self.unpacked_dir = cache_dir / "unpacked"
        self.unpacked_dir.mkdir(parents=True, exist_ok=True)
        self.sources = SourceManager(cache_dir, local_server_dir=local_server_dir)
        self.exporter = ExportManager(ffmpeg_path=ffmpeg_path)
        self.catalog_cache: dict[str, Any] = {
            "birthdayGroups": [],
            "otherGroups": [],
            "costumesByChar": {},
        }
        self.entries_by_id: dict[int, dict[str, Any]] = {}
        self.groups_by_key: dict[str, dict[str, Any]] = {}
        self.lock = threading.Lock()
        self._prefetch_lock = threading.Lock()
        self._prefetch_jobs: dict[str, dict[str, Any]] = {}
        self._active_prefetch_id: str | None = None
        if self.sources.load_cached():
            self.rebuild_catalog()

    def status_dict(self) -> dict[str, Any]:
        with self.lock:
            st = self.sources.status()
        ff = probe_ffmpeg(self.exporter.ffmpeg_path)
        st["ffmpegAvailable"] = ff["available"]
        st["ffmpegPath"] = ff["path"]
        return st

    def rebuild_catalog(self, updated: SourceManager | None = None) -> dict[str, Any]:
        source = updated or self.sources
        cat = build_catalog(source.master, bundle_exists=source.bundle_exists)
        entries: dict[int, dict[str, Any]] = {}
        groups: dict[str, dict[str, Any]] = {}
        for g in cat["birthdayGroups"] + cat["otherGroups"]:
            groups[g["key"]] = g
            for e in g["entries"]:
                entries[int(e["id"])] = e
        self.sources = source
        self.catalog_cache = cat
        self.entries_by_id = entries
        self.groups_by_key = groups
        return cat

    def _safe_asset_path(self, rel: str) -> Path | None:
        try:
            clean = unquote(rel).lstrip("/")
        except Exception:
            return None
        target = (self.unpacked_dir / clean).resolve()
        root = self.unpacked_dir.resolve()
        if target == root or root in target.parents:
            return target
        return None

    def validate_audio_path(self, audio_path: str) -> Path:
        if not isinstance(audio_path, str) or not audio_path.strip():
            raise BadRequestError("音频文件路径无效")
        target = Path(audio_path).resolve()
        root = self.unpacked_dir.resolve()
        if root not in target.parents:
            raise BadRequestError("音频路径不在缓存目录范围内")
        if not target.is_file():
            raise BadRequestError("找不到对应的语音音频文件")
        return target

    def entry_paths(self, entry: dict[str, Any], costume_bundle: str | None = None) -> dict[str, Any]:
        model_bundle = (costume_bundle or entry["modelBundleName"]).strip()
        motion_bundle = entry["motionBundleName"]
        voice_bundle = entry["voiceBundleName"]
        m_hash = hashlib.sha1(model_bundle.encode()).hexdigest()[:12]
        m_rel = f"models/{sanitize_filename(Path(model_bundle).name)}_{m_hash}"
        m_dir = self.unpacked_dir / m_rel
        cue = entry.get("voice") or f"cue_{entry['id']}"
        v_hash = hashlib.sha1(f"{voice_bundle}|{cue}".encode()).hexdigest()[:12]
        safe_cue = sanitize_filename(cue)
        wav_rel = f"voices/{v_hash}/{safe_cue}.wav"
        lip_rel = f"voices/{v_hash}/{safe_cue}.lipsync.json"
        ready_path = self.unpacked_dir / "entries" / f"{entry['id']}_{m_hash}.ready"
        return {
            "model_bundle": model_bundle,
            "motion_bundle": motion_bundle,
            "voice_bundle": voice_bundle,
            "m_hash": m_hash,
            "m_rel": m_rel,
            "m_dir": m_dir,
            "cue": cue,
            "wav_rel": wav_rel,
            "lip_rel": lip_rel,
            "wav_path": self.unpacked_dir / wav_rel,
            "lip_path": self.unpacked_dir / lip_rel,
            "ready_path": ready_path,
        }

    @staticmethod
    def _motion_candidates_for(entry: dict[str, Any], sources: SourceManager | None = None) -> list[str]:
        motion_bundle = entry.get("motionBundleName") or ""
        motion_candidates: list[str] = []
        for cand in [motion_bundle, *(entry.get("motionBundleFallbacks") or [])]:
            if cand and cand not in motion_candidates:
                motion_candidates.append(cand)
        if motion_bundle.startswith("live2d/motion/") and motion_bundle.endswith("_motion_base"):
            stem = motion_bundle[len("live2d/motion/"):-len("_motion_base")]
            alt_stem = stem[3:] if stem.startswith("v2_") else f"v2_{stem}"
            alt_bundle = f"live2d/motion/{alt_stem}_motion_base"
            if alt_bundle not in motion_candidates and (sources is None or sources.bundle_exists(alt_bundle)):
                motion_candidates.append(alt_bundle)
        return motion_candidates

    def is_entry_prepared(self, entry: dict[str, Any]) -> bool:
        paths = self.entry_paths(entry)
        m_dir = paths["m_dir"]
        if not ((m_dir / "model.model3.json").is_file() and (m_dir / "targets.json").is_file()):
            return False
        if not (paths["wav_path"].is_file() and paths["lip_path"].is_file()):
            return False
        if paths["ready_path"].is_file():
            return True

        m_hash = paths["m_hash"]
        motion_candidates = self._motion_candidates_for(entry)

        def clip_cached(clip_name: str, kind: str) -> bool:
            if not clip_name:
                return True
            safe_clip = sanitize_filename(clip_name.lower())
            if (m_dir / "clips" / f"{safe_clip}.motion3.json").is_file():
                return True
            for cand in [*motion_candidates, paths["model_bundle"]]:
                mo_hash = hashlib.sha1(f"{cand}|{m_hash}".encode()).hexdigest()[:12]
                p = self.unpacked_dir / f"motions/{mo_hash}/{kind}_{safe_clip}.motion3.json"
                if p.is_file() and p.stat().st_size > 20:
                    return True
            return False

        return clip_cached(entry.get("motion") or "", "body") and clip_cached(entry.get("expression") or "", "face")

    def group_cache_status(self, group_key: str) -> dict[str, Any]:
        with self.lock:
            group = self.groups_by_key.get(group_key)
        if not group:
            raise KeyError(f"找不到指定的语音分组 {group_key}")
        entries = group.get("entries") or []
        cached_ids = [int(e["id"]) for e in entries if self.is_entry_prepared(e)]
        return {
            "groupKey": group_key,
            "total": len(entries),
            "cachedCount": len(cached_ids),
            "cachedEntryIds": cached_ids,
        }

    def prepare_entry(
        self,
        entry_id: int,
        costume_bundle: str | None = None,
        bg_bundle: str | None = None,
    ) -> dict[str, Any]:
        with self.lock:
            entry = self.entries_by_id.get(entry_id)
            sources = self.sources
        if not entry:
            raise KeyError(f"找不到语音条目 {entry_id}")

        paths = self.entry_paths(entry, costume_bundle=costume_bundle)
        model_bundle = paths["model_bundle"]
        voice_bundle = paths["voice_bundle"]
        m_hash = paths["m_hash"]
        m_rel = paths["m_rel"]
        m_dir = paths["m_dir"]

        # 1. Model (fast-path when already unpacked on disk)
        m_bytes: bytes | None = None

        def get_model_bytes() -> bytes:
            nonlocal m_bytes
            if m_bytes is None:
                m_bytes = sources.get_bundle_bytes(model_bundle)
            return m_bytes

        model_json_path = m_dir / "model.model3.json"
        targets_path = m_dir / "targets.json"
        if model_json_path.is_file() and targets_path.is_file():
            targets = json.loads(targets_path.read_text(encoding="utf-8"))
        else:
            model_info = unpack_live2d_model(get_model_bytes(), model_bundle, m_dir)
            targets = model_info["targets"]

        # 2. Motion & Expression (search primary + v2/v1 fallback motion bundles, then model bundle)
        motion_candidates = self._motion_candidates_for(entry, sources=sources)
        bundle_bytes_cache: dict[str, bytes] = {}

        def get_cached_bundle_bytes(bname: str) -> bytes:
            if bname not in bundle_bytes_cache:
                bundle_bytes_cache[bname] = sources.get_bundle_bytes(bname)
            return bundle_bytes_cache[bname]

        def resolve_clip(clip_name: str, kind: str) -> str | None:
            if not clip_name:
                return None
            safe_clip = sanitize_filename(clip_name.lower())
            # Embedded clip inside model bundle?
            emb_rel = f"{m_rel}/clips/{safe_clip}.motion3.json"
            if (self.unpacked_dir / emb_rel).is_file():
                return emb_rel

            for cand_bundle in motion_candidates:
                mo_hash = hashlib.sha1(f"{cand_bundle}|{m_hash}".encode()).hexdigest()[:12]
                out_rel = f"motions/{mo_hash}/{kind}_{safe_clip}.motion3.json"
                out_path = self.unpacked_dir / out_rel
                if out_path.is_file() and out_path.stat().st_size > 20:
                    return out_rel
                try:
                    mo_bytes = get_cached_bundle_bytes(cand_bundle)
                    res = unpack_motion_clip(mo_bytes, cand_bundle, clip_name, targets, out_path)
                    if res is not None:
                        return out_rel
                except Exception:
                    continue

            fb_hash = hashlib.sha1(f"{model_bundle}|{m_hash}".encode()).hexdigest()[:12]
            fb_rel = f"motions/{fb_hash}/{kind}_{safe_clip}.motion3.json"
            fb_path = self.unpacked_dir / fb_rel
            if fb_path.is_file() and fb_path.stat().st_size > 20:
                return fb_rel
            res = unpack_motion_clip(get_model_bytes(), model_bundle, clip_name, targets, fb_path)
            return fb_rel if res is not None else None

        motion_rel = resolve_clip(entry.get("motion") or "", "body")
        expr_rel = resolve_clip(entry.get("expression") or "", "face")

        # Anti-A-pose safety net: never leave character without a body pose when a motion bundle exists
        if motion_rel is None:
            for cand_bundle in motion_candidates:
                mo_hash = hashlib.sha1(f"{cand_bundle}|{m_hash}".encode()).hexdigest()[:12]
                fb_rel = f"motions/{mo_hash}/body__fallback_idle.motion3.json"
                fb_path = self.unpacked_dir / fb_rel
                if fb_path.is_file() and fb_path.stat().st_size > 20:
                    motion_rel = fb_rel
                    break
                try:
                    mo_bytes = get_cached_bundle_bytes(cand_bundle)
                    if unpack_fallback_idle_clip(mo_bytes, cand_bundle, targets, fb_path) is not None:
                        motion_rel = fb_rel
                        break
                except Exception:
                    continue

        # 3. Voice WAV + LipSync (fast-path when already unpacked on disk)
        cue = paths["cue"]
        wav_rel = paths["wav_rel"]
        wav_path = paths["wav_path"]
        lip_path = paths["lip_path"]
        if wav_path.is_file() and lip_path.is_file():
            voice_res = {
                "wav": str(wav_path),
                "lipSync": json.loads(lip_path.read_text(encoding="utf-8")),
            }
        else:
            v_bytes = sources.get_bundle_bytes(voice_bundle)
            voice_res = unpack_voice_cue(v_bytes, voice_bundle, cue, wav_path, lip_path)

        # 4. Default HD Shibuya background (best-effort; frontend falls back to bundled bg_sekai.png)
        bg_rel = None
        bg_candidates = [bg_bundle] if bg_bundle else ["area/common_bg", "worldmap/background/area1", "character_archive/bg_area_small"]
        for cand in bg_candidates:
            if not cand:
                continue
            try:
                b_hash = hashlib.sha1(cand.encode()).hexdigest()[:10]
                cand_rel = f"backgrounds/{sanitize_filename(Path(cand).name)}_{b_hash}.png"
                cand_path = self.unpacked_dir / cand_rel
                if cand_path.is_file() and cand_path.stat().st_size > 100:
                    bg_rel = cand_rel
                    break
                if not sources.bundle_exists(cand):
                    continue
                b_bytes = sources.get_bundle_bytes(cand)
                unpack_background_texture(b_bytes, cand, cand_path)
                bg_rel = cand_rel
                break
            except Exception:
                continue

        try:
            _write_bytes_atomic(paths["ready_path"], b"1")
        except Exception:
            pass

        return {
            "entry": entry,
            "modelBundle": model_bundle,
            "modelUrl": f"/api/assets/{m_rel}/model.model3.json?token={self.token}",
            "motionUrl": f"/api/assets/{motion_rel}?token={self.token}" if motion_rel else None,
            "expressionUrl": f"/api/assets/{expr_rel}?token={self.token}" if expr_rel else None,
            "voiceUrl": f"/api/assets/{wav_rel}?token={self.token}",
            "voicePath": voice_res["wav"],
            "lipSync": voice_res["lipSync"],
            "bgUrl": f"/api/assets/{bg_rel}?token={self.token}" if bg_rel else None,
        }

    @staticmethod
    def _snapshot_prefetch_job(job: dict[str, Any]) -> dict[str, Any]:
        return {
            "jobId": job["jobId"],
            "groupKey": job["groupKey"],
            "status": job["status"],
            "stage": job["stage"],
            "total": job["total"],
            "completed": job["completed"],
            "failed": job["failed"],
            "bundlesTotal": job["bundlesTotal"],
            "bundlesDone": job["bundlesDone"],
            "currentLabel": job["currentLabel"],
            "cachedEntryIds": list(job["cachedEntryIds"]),
            "errors": list(job["errors"]),
        }

    def start_prepare_group(self, group_key: str) -> dict[str, Any]:
        with self.lock:
            group = self.groups_by_key.get(group_key)
            sources = self.sources
        if not group:
            raise KeyError(f"找不到指定的语音分组 {group_key}")

        self.cancel_prepare_group()

        entries = list(group.get("entries") or [])
        already_cached = [int(e["id"]) for e in entries if self.is_entry_prepared(e)]
        uncached = [e for e in entries if int(e["id"]) not in set(already_cached)]
        job_id = uuid.uuid4().hex[:12]

        if not uncached:
            done_job = {
                "jobId": job_id,
                "groupKey": group_key,
                "status": "done",
                "stage": "done",
                "total": len(entries),
                "completed": len(entries),
                "failed": 0,
                "bundlesTotal": 0,
                "bundlesDone": 0,
                "currentLabel": "",
                "cachedEntryIds": already_cached,
                "errors": [],
                "_cancel": threading.Event(),
                "_thread": None,
            }
            with self._prefetch_lock:
                self._prefetch_jobs[job_id] = done_job
            return self._snapshot_prefetch_job(done_job)

        cancel_ev = threading.Event()
        job: dict[str, Any] = {
            "jobId": job_id,
            "groupKey": group_key,
            "status": "running",
            "stage": "downloading",
            "total": len(entries),
            "completed": len(already_cached),
            "failed": 0,
            "bundlesTotal": 0,
            "bundlesDone": 0,
            "currentLabel": "",
            "cachedEntryIds": list(already_cached),
            "errors": [],
            "_cancel": cancel_ev,
            "_thread": None,
        }

        def worker() -> None:
            try:
                # 1. Deduplicate unique AssetBundles across all uncached entries
                needed_bundles: list[str] = []
                seen_bundles: set[str] = set()

                def add_bundle(bname: str | None) -> None:
                    if not bname or bname in seen_bundles:
                        return
                    if sources.bundle_exists(bname):
                        seen_bundles.add(bname)
                        needed_bundles.append(bname)

                for e in uncached:
                    paths = self.entry_paths(e)
                    m_dir = paths["m_dir"]
                    if not ((m_dir / "model.model3.json").is_file() and (m_dir / "targets.json").is_file()):
                        add_bundle(paths["model_bundle"])
                    if not (paths["wav_path"].is_file() and paths["lip_path"].is_file()):
                        add_bundle(paths["voice_bundle"])
                    need_motion = False
                    for clip_name, kind in ((e.get("motion") or "", "body"), (e.get("expression") or "", "face")):
                        if not clip_name:
                            continue
                        safe_clip = sanitize_filename(clip_name.lower())
                        if (m_dir / "clips" / f"{safe_clip}.motion3.json").is_file():
                            continue
                        mo_hash = hashlib.sha1(f"{paths['motion_bundle']}|{paths['m_hash']}".encode()).hexdigest()[:12]
                        out_path = self.unpacked_dir / f"motions/{mo_hash}/{kind}_{safe_clip}.motion3.json"
                        if not (out_path.is_file() and out_path.stat().st_size > 20):
                            need_motion = True
                            break
                    if need_motion:
                        add_bundle(paths["motion_bundle"])

                bg_cand_chosen: str | None = None
                for cand in ("area/common_bg", "worldmap/background/area1", "character_archive/bg_area_small"):
                    b_hash = hashlib.sha1(cand.encode()).hexdigest()[:10]
                    cand_rel = f"backgrounds/{sanitize_filename(Path(cand).name)}_{b_hash}.png"
                    cand_path = self.unpacked_dir / cand_rel
                    if cand_path.is_file() and cand_path.stat().st_size > 100:
                        bg_cand_chosen = cand
                        break
                    if sources.bundle_exists(cand):
                        bg_cand_chosen = cand
                        add_bundle(cand)
                        break

                missing_bundles = [b for b in needed_bundles if not sources.is_bundle_cached_locally(b)]
                with self._prefetch_lock:
                    job["bundlesTotal"] = len(missing_bundles)

                # Stage 1: Parallel CDN / local bundle fetch
                if missing_bundles and not cancel_ev.is_set():
                    with ThreadPoolExecutor(max_workers=8) as pool:
                        futs = {pool.submit(sources.get_bundle_bytes, b): b for b in missing_bundles}
                        for fut in as_completed(futs):
                            bname = futs[fut]
                            if cancel_ev.is_set():
                                break
                            try:
                                fut.result()
                            except Exception as exc:
                                with self._prefetch_lock:
                                    if len(job["errors"]) < 20:
                                        job["errors"].append(f"{bname}: {exc}")
                            finally:
                                with self._prefetch_lock:
                                    job["bundlesDone"] += 1

                if cancel_ev.is_set():
                    with self._prefetch_lock:
                        job["status"] = "cancelled"
                        job["stage"] = "cancelled"
                        job["currentLabel"] = ""
                    return

                # Stage 2: Batch unpack unique models, voices, motions & finalize entries
                with self._prefetch_lock:
                    job["stage"] = "unpacking"

                if bg_cand_chosen and not cancel_ev.is_set():
                    try:
                        b_hash = hashlib.sha1(bg_cand_chosen.encode()).hexdigest()[:10]
                        cand_rel = f"backgrounds/{sanitize_filename(Path(bg_cand_chosen).name)}_{b_hash}.png"
                        cand_path = self.unpacked_dir / cand_rel
                        if not (cand_path.is_file() and cand_path.stat().st_size > 100):
                            unpack_background_texture(sources.get_bundle_bytes(bg_cand_chosen), bg_cand_chosen, cand_path)
                    except Exception:
                        pass

                # 2a. Unpack unique missing models
                model_targets: dict[str, dict[str, list[str]]] = {}
                seen_models: set[str] = set()
                for e in uncached:
                    if cancel_ev.is_set():
                        break
                    paths = self.entry_paths(e)
                    mb = paths["model_bundle"]
                    m_dir = paths["m_dir"]
                    targets_path = m_dir / "targets.json"
                    if mb in seen_models:
                        continue
                    seen_models.add(mb)
                    if (m_dir / "model.model3.json").is_file() and targets_path.is_file():
                        try:
                            model_targets[mb] = json.loads(targets_path.read_text(encoding="utf-8"))
                        except Exception:
                            pass
                        continue
                    try:
                        info = unpack_live2d_model(sources.get_bundle_bytes(mb), mb, m_dir)
                        model_targets[mb] = info["targets"]
                    except Exception:
                        pass

                # 2b. Batch-decode voices grouped by voiceBundleName
                voices_by_bundle: dict[str, list[tuple[str, Path, Path]]] = {}
                for e in uncached:
                    paths = self.entry_paths(e)
                    if paths["wav_path"].is_file() and paths["lip_path"].is_file():
                        continue
                    voices_by_bundle.setdefault(paths["voice_bundle"], []).append(
                        (paths["cue"], paths["wav_path"], paths["lip_path"])
                    )
                for vb, cue_targets in voices_by_bundle.items():
                    if cancel_ev.is_set():
                        break
                    try:
                        unpack_voice_cues_batch(sources.get_bundle_bytes(vb), vb, cue_targets)
                    except Exception:
                        pass

                # 2c. Batch-extract clips grouped by primary motionBundleName
                clips_by_bundle: dict[str, list[tuple[str, dict[str, list[str]], Path]]] = {}
                for e in uncached:
                    paths = self.entry_paths(e)
                    mb = paths["model_bundle"]
                    targets = model_targets.get(mb)
                    if not targets:
                        continue
                    mo_bundle = paths["motion_bundle"]
                    mo_hash = hashlib.sha1(f"{mo_bundle}|{paths['m_hash']}".encode()).hexdigest()[:12]
                    for clip_name, kind in ((e.get("motion") or "", "body"), (e.get("expression") or "", "face")):
                        if not clip_name:
                            continue
                        safe_clip = sanitize_filename(clip_name.lower())
                        if (paths["m_dir"] / "clips" / f"{safe_clip}.motion3.json").is_file():
                            continue
                        out_path = self.unpacked_dir / f"motions/{mo_hash}/{kind}_{safe_clip}.motion3.json"
                        if out_path.is_file() and out_path.stat().st_size > 20:
                            continue
                        clips_by_bundle.setdefault(mo_bundle, []).append((clip_name, targets, out_path))
                for mo_bundle, clip_reqs in clips_by_bundle.items():
                    if cancel_ev.is_set():
                        break
                    try:
                        unpack_motion_clips_batch(sources.get_bundle_bytes(mo_bundle), mo_bundle, clip_reqs)
                    except Exception:
                        pass

                # 2d. Finalize each entry (handles v2<->v1 fallback, idle fallback, and ready marker)
                for e in uncached:
                    if cancel_ev.is_set():
                        break
                    eid = int(e["id"])
                    label = e.get("speakerLabel") or e.get("characterName") or str(eid)
                    with self._prefetch_lock:
                        job["currentLabel"] = label
                    try:
                        self.prepare_entry(eid)
                        with self._prefetch_lock:
                            if eid not in job["cachedEntryIds"]:
                                job["cachedEntryIds"].append(eid)
                            job["completed"] += 1
                    except Exception as exc:
                        with self._prefetch_lock:
                            job["failed"] += 1
                            if len(job["errors"]) < 20:
                                job["errors"].append(f"{label}: {exc}")

                with self._prefetch_lock:
                    if cancel_ev.is_set():
                        job["status"] = "cancelled"
                        job["stage"] = "cancelled"
                    else:
                        job["status"] = "done"
                        job["stage"] = "done"
                    job["currentLabel"] = ""
            except Exception as exc:
                with self._prefetch_lock:
                    job["status"] = "cancelled" if cancel_ev.is_set() else "error"
                    job["stage"] = job["status"]
                    job["currentLabel"] = ""
                    if len(job["errors"]) < 20:
                        job["errors"].append(str(exc))

        th = threading.Thread(target=worker, daemon=True)
        job["_thread"] = th
        with self._prefetch_lock:
            self._prefetch_jobs[job_id] = job
            self._active_prefetch_id = job_id
        th.start()
        return self._snapshot_prefetch_job(job)

    def get_prepare_group_status(self, job_id: str) -> dict[str, Any]:
        with self._prefetch_lock:
            job = self._prefetch_jobs.get(job_id)
            if not job:
                raise KeyError(f"找不到批量下载任务 {job_id}")
            return self._snapshot_prefetch_job(job)

    def cancel_prepare_group(self, job_id: str | None = None, wait: bool = False) -> dict[str, Any]:
        threads: list[threading.Thread] = []
        with self._prefetch_lock:
            targets = (
                [self._prefetch_jobs[job_id]]
                if job_id and job_id in self._prefetch_jobs
                else list(self._prefetch_jobs.values())
            )
            for job in targets:
                job["_cancel"].set()
                if job["status"] == "running":
                    job["status"] = "cancelled"
                    job["stage"] = "cancelled"
                    job["currentLabel"] = ""
                th = job.get("_thread")
                if th is not None and th.is_alive():
                    threads.append(th)
            if not job_id:
                self._active_prefetch_id = None
        if wait:
            for th in threads:
                th.join(timeout=2.0)
        return {"ok": True}


def make_handler(state: VoiceAppState, server_ref: list[ThreadingHTTPServer] | None = None):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args):
            pass

        def _send_cors(self):
            origin = (self.headers.get("Origin") or "").strip()
            if origin in ALLOWED_ORIGINS:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header(
                "Access-Control-Allow-Headers",
                "Content-Type, X-AllegroVoice-Token, X-SekaiVoice-Token, X-Frame-Count",
            )
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

        def _send_json(self, code: int, obj: Any):
            data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self._send_cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _authorized(self, qs: dict[str, list[str]]) -> bool:
            for header_name in ("X-AllegroVoice-Token", "X-SekaiVoice-Token"):
                hdr = self.headers.get(header_name, "")
                if hdr and secrets.compare_digest(hdr, state.token):
                    return True
            qtok = (qs.get("token") or [""])[0]
            return bool(qtok and secrets.compare_digest(qtok, state.token))

        def _read_body(self, max_bytes: int = 128 * 1024 * 1024) -> bytes:
            raw_len = self.headers.get("Content-Length")
            if raw_len is None or raw_len == "":
                return b""
            try:
                length = int(raw_len)
            except ValueError as exc:
                raise BadRequestError("请求头 Content-Length 无效") from exc
            if length < 0 or length > max_bytes:
                raise BadRequestError("请求体大小超出允许范围")
            if length == 0:
                return b""
            chunks: list[bytes] = []
            remaining = length
            while remaining > 0:
                chunk = self.rfile.read(remaining)
                if not chunk:
                    raise BadRequestError("请求体读取不完整")
                chunks.append(chunk)
                remaining -= len(chunk)
            return b"".join(chunks)

        def do_OPTIONS(self):
            self.send_response(204)
            self._send_cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self):
            parsed = urlsplit(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if path == "/api/health":
                with state.lock:
                    ready = bool(state.sources.master.get("systemLive2ds"))
                return self._send_json(200, {"ok": True, "ready": ready})

            if not self._authorized(qs):
                return self._send_json(401, {"ok": False, "error": "本地服务未授权"})

            if path == "/api/status":
                return self._send_json(200, {"ok": True, "status": state.status_dict()})

            if path == "/api/catalog":
                with state.lock:
                    cat = dict(state.catalog_cache)
                return self._send_json(200, {"ok": True, **cat, "status": state.status_dict()})

            if path == "/api/group-cache-status":
                group_key = (qs.get("groupKey") or [""])[0]
                if not group_key:
                    return self._send_json(400, {"ok": False, "error": "缺少分组标识"})
                try:
                    return self._send_json(200, {"ok": True, **state.group_cache_status(group_key)})
                except KeyError as exc:
                    return self._send_json(404, {"ok": False, "error": str(exc)})

            if path == "/api/prepare-group/status":
                job_id = (qs.get("jobId") or [""])[0]
                if not job_id:
                    return self._send_json(400, {"ok": False, "error": "缺少任务编号"})
                try:
                    return self._send_json(200, {"ok": True, **state.get_prepare_group_status(job_id)})
                except KeyError as exc:
                    return self._send_json(404, {"ok": False, "error": str(exc)})

            if path.startswith("/api/assets/"):
                rel = path[len("/api/assets/"):]
                target = state._safe_asset_path(rel)
                if not target or not target.is_file():
                    return self._send_json(404, {"ok": False, "error": "找不到请求的资源文件"})
                data = target.read_bytes()
                ext = target.suffix.lower()
                ctype = EXTRA_MIME.get(ext) or mimetypes.guess_type(str(target))[0] or "application/octet-stream"
                self.send_response(200)
                self._send_cors()
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                self.wfile.write(data)
                return

            return self._send_json(404, {"ok": False, "error": "接口不存在"})

        def do_POST(self):
            parsed = urlsplit(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if not self._authorized(qs):
                return self._send_json(401, {"ok": False, "error": "本地服务未授权"})

            try:
                if path == "/api/shutdown":
                    state.cancel_prepare_group()
                    state.exporter.cancel_all()
                    self._send_json(200, {"ok": True})
                    if server_ref and server_ref[0]:
                        threading.Thread(target=server_ref[0].shutdown, daemon=True).start()
                    return

                if path.startswith("/api/export/frames/"):
                    job_id = path[len("/api/export/frames/"):].strip("/")
                    raw_frames = self.headers.get("X-Frame-Count", "0")
                    try:
                        frame_count = int(raw_frames)
                    except ValueError as exc:
                        raise BadRequestError("请求头 X-Frame-Count 无效") from exc
                    raw = self._read_body(max_bytes=256 * 1024 * 1024)
                    res = state.exporter.write_frames(job_id, raw, frame_count)
                    return self._send_json(200, {"ok": True, **res})

                body = self._read_body(max_bytes=8 * 1024 * 1024)
                try:
                    payload = json.loads(body.decode("utf-8")) if body else {}
                except ValueError as exc:
                    raise BadRequestError("请求体 JSON 格式无效") from exc
                if not isinstance(payload, dict):
                    raise BadRequestError("请求体必须为 JSON 对象")

                if path == "/api/check-voices":
                    with state.lock:
                        count = state.sources.check_voice_updates(force=bool(payload.get("force")))
                    return self._send_json(200, {"ok": True, "count": count})

                if path == "/api/sync":
                    state.cancel_prepare_group(wait=True)
                    with state.lock:
                        local_override = Path(payload["localServerDir"]) if payload.get("localServerDir") else None
                        updated = state.sources.clone_for_sync(local_server_dir=local_override)
                        mode = payload.get("mode") or updated.mode
                        use_cache = bool(payload.get("useCache", False))
                        if mode == "local":
                            updated.sync_local_server()
                        elif not (use_cache and updated.load_cached_public()):
                            updated.sync_public()
                        cat = state.rebuild_catalog(updated)
                    return self._send_json(200, {"ok": True, "status": state.status_dict(), **cat})

                if path == "/api/prepare-entry":
                    entry_id = int(payload["entryId"])
                    res = state.prepare_entry(
                        entry_id,
                        costume_bundle=payload.get("costumeBundle"),
                        bg_bundle=payload.get("bgBundle"),
                    )
                    return self._send_json(200, {"ok": True, **res})

                if path == "/api/prepare-group/start":
                    group_key = str(payload.get("groupKey") or "")
                    if not group_key:
                        raise BadRequestError("缺少分组标识")
                    res = state.start_prepare_group(group_key)
                    return self._send_json(200, {"ok": True, **res})

                if path == "/api/prepare-group/cancel":
                    job_id = payload.get("jobId")
                    res = state.cancel_prepare_group(str(job_id) if job_id else None)
                    return self._send_json(200, res)

                if path.startswith("/api/prepare-group/cancel/"):
                    job_id = path[len("/api/prepare-group/cancel/"):].strip("/")
                    res = state.cancel_prepare_group(job_id)
                    return self._send_json(200, res)

                if path == "/api/export/start":
                    audio_path = state.validate_audio_path(str(payload.get("audioPath") or ""))
                    res = state.exporter.start(
                        width=int(payload["width"]),
                        height=int(payload["height"]),
                        fps=int(payload.get("fps", 60)),
                        fmt=str(payload["format"]),
                        audio_path=audio_path,
                        output_path=payload["outputPath"],
                        duration_sec=float(payload["durationSec"]),
                        vflip=bool(payload.get("vflip", True)),
                        hardware=bool(payload.get("hardware", True)),
                        encoded=bool(payload.get("encoded", False)),
                    )
                    return self._send_json(200, {"ok": True, **res})

                if path.startswith("/api/export/finish/"):
                    job_id = path[len("/api/export/finish/"):].strip("/")
                    res = state.exporter.finish(job_id)
                    return self._send_json(200, res)

                if path.startswith("/api/export/cancel/"):
                    job_id = path[len("/api/export/cancel/"):].strip("/")
                    res = state.exporter.cancel(job_id)
                    return self._send_json(200, res)

                if path == "/api/export/group-text":
                    group_key = str(payload["groupKey"])
                    output_dir = str(payload["outputDir"])
                    with state.lock:
                        group = state.groups_by_key.get(group_key)
                    if not group:
                        return self._send_json(404, {"ok": False, "error": "找不到指定的语音分组"})
                    txt_path, json_path = export_group_text(group, output_dir)
                    return self._send_json(200, {"ok": True, "txtPath": str(txt_path), "jsonPath": str(json_path)})

                return self._send_json(404, {"ok": False, "error": "接口不存在"})
            except BadRequestError as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})
            except KeyError as exc:
                return self._send_json(404, {"ok": False, "error": str(exc)})
            except Exception as exc:
                return self._send_json(500, {"ok": False, "error": str(exc)})

    return Handler


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Allegro Voice Python Backend")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--token", type=str, default="")
    parser.add_argument("--cache-dir", type=str, default=str(Path.home() / ".allegrovoice-cache"))
    parser.add_argument("--local-server-dir", type=str, default="")
    parser.add_argument("--ffmpeg-path", type=str, default="")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)

    ffmpeg_path = args.ffmpeg_path or os.environ.get("ALLEGRO_VOICE_FFMPEG") or os.environ.get("FFMPEG_PATH") or ""
    if args.self_test:
        import cridecoder  # noqa: F401
        import cryptography  # noqa: F401
        import msgpack  # noqa: F401
        import unity_rs  # noqa: F401
        print(json.dumps({"ok": True, "ffmpeg": probe_ffmpeg(ffmpeg_path)}, ensure_ascii=False))
        return 0

    token = os.environ.get("ALLEGRO_VOICE_TOKEN") or args.token or secrets.token_hex(24)
    local_dir = Path(args.local_server_dir) if args.local_server_dir else None
    state = VoiceAppState(Path(args.cache_dir), local_dir, token, ffmpeg_path=ffmpeg_path)
    atexit.register(state.cancel_prepare_group)
    atexit.register(state.exporter.cancel_all)
    server_ref: list[ThreadingHTTPServer] = []
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(state, server_ref))
    server_ref.append(server)
    actual_port = server.server_address[1]
    print("READY " + json.dumps({"port": actual_port, "pid": os.getpid()}), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        state.exporter.cancel_all()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
