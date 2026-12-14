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
    _write_bytes_atomic, unpack_background_texture, unpack_fallback_idle_clip, unpack_live2d_model,
    unpack_motion_clip, unpack_motion_clips_batch, unpack_voice_cue, unpack_voice_cues_batch,
)

EXTRA_MIME = {".json": "application/json; charset=utf-8", ".moc3": "application/octet-stream", ".png": "image/png", ".wav": "audio/wav"}
ALLOWED_ORIGINS = {"app://local", "http://localhost:5178", "http://127.0.0.1:5178"}
DEFAULT_BG_CANDIDATES = ("area/common_bg", "worldmap/background/area1", "character_archive/bg_area_small")


class BadRequestError(ValueError):
    """Client sent malformed request parameters or body."""


def _sha1_12(text: str) -> str:
    return hashlib.sha1(text.encode()).hexdigest()[:12]


def _scandir_names(directory: Path, dirs: bool = False) -> frozenset[str]:
    try:
        with os.scandir(directory) as it:
            return frozenset(e.name for e in it if (e.is_dir() if dirs else e.is_file()))
    except OSError:
        return frozenset()


class VoiceAppState:
    def __init__(self, cache_dir: Path, local_server_dir: Path | None, token: str, ffmpeg_path: str | None = None):
        self.token, self.cache_dir, self.unpacked_dir = token, cache_dir, cache_dir / "unpacked"
        self.unpacked_dir.mkdir(parents=True, exist_ok=True)
        self.sources = SourceManager(cache_dir, local_server_dir=local_server_dir)
        self.exporter = ExportManager(ffmpeg_path=ffmpeg_path)
        self.catalog_cache: dict[str, Any] = {"birthdayGroups": [], "otherGroups": [], "costumesByChar": {}}
        self.entries_by_id: dict[int, dict[str, Any]] = {}
        self.groups_by_key: dict[str, dict[str, Any]] = {}
        self.lock, self._prefetch_lock, self._prepared_lock = threading.Lock(), threading.Lock(), threading.Lock()
        self._prefetch_jobs: dict[str, dict[str, Any]] = {}
        self._model_path_cache: dict[str, tuple[str, str, Path]] = {}
        self._mo_hash_cache: dict[tuple[str, str], str] = {}
        self._entry_keys_cache: dict[int, tuple[str, str, str]] = {}
        self._prepared_cache: dict[tuple[int, str, str], dict[str, Any]] = {}
        if self.sources.load_cached():
            self.rebuild_catalog()

    def status_dict(self) -> dict[str, Any]:
        with self.lock:
            st = self.sources.status()
        ff = probe_ffmpeg(self.exporter.ffmpeg_path)
        return {**st, "ffmpegAvailable": ff["available"], "ffmpegPath": ff["path"]}

    def rebuild_catalog(self, updated: SourceManager | None = None) -> dict[str, Any]:
        source = updated or self.sources
        cat = build_catalog(source.master, bundle_exists=source.bundle_exists)
        all_groups = cat["birthdayGroups"] + cat["otherGroups"]
        self.sources, self.catalog_cache = source, cat
        self.entries_by_id = {int(e["id"]): e for g in all_groups for e in g["entries"]}
        self.groups_by_key = {g["key"]: g for g in all_groups}
        self._entry_keys_cache.clear()
        with self._prepared_lock:
            self._prepared_cache.clear()
        return cat

    def _safe_asset_path(self, rel: str) -> Path | None:
        try:
            target, root = (self.unpacked_dir / unquote(rel).lstrip("/")).resolve(), self.unpacked_dir.resolve()
            return target if target == root or root in target.parents else None
        except Exception:
            return None

    def validate_audio_path(self, audio_path: str) -> Path:
        if not isinstance(audio_path, str) or not audio_path.strip():
            raise BadRequestError("音频文件路径无效")
        target = Path(audio_path).resolve()
        if self.unpacked_dir.resolve() not in target.parents:
            raise BadRequestError("音频路径不在缓存目录范围内")
        if not target.is_file():
            raise BadRequestError("找不到对应的语音音频文件")
        return target

    def _model_loc(self, model_bundle: str) -> tuple[str, str, Path]:
        if cached := self._model_path_cache.get(model_bundle):
            return cached
        m_hash = _sha1_12(model_bundle)
        m_rel = f"models/{sanitize_filename(Path(model_bundle).name)}_{m_hash}"
        loc = self._model_path_cache[model_bundle] = (m_hash, m_rel, self.unpacked_dir / m_rel)
        return loc

    def _mo_hash(self, bundle_name: str, m_hash: str) -> str:
        key = (bundle_name, m_hash)
        if cached := self._mo_hash_cache.get(key):
            return cached
        h = self._mo_hash_cache[key] = _sha1_12(f"{bundle_name}|{m_hash}")
        return h

    def _clip_rel(self, bundle_name: str, m_hash: str, kind: str, safe_clip: str) -> str:
        return f"motions/{self._mo_hash(bundle_name, m_hash)}/{kind}_{safe_clip}.motion3.json"

    @staticmethod
    def _bg_rel(cand: str) -> str:
        return f"backgrounds/{sanitize_filename(Path(cand).name)}_{hashlib.sha1(cand.encode()).hexdigest()[:10]}.png"

    def entry_paths(self, entry: dict[str, Any], costume_bundle: str | None = None) -> dict[str, Any]:
        mb = (costume_bundle or entry["modelBundleName"]).strip()
        m_hash, m_rel, m_dir = self._model_loc(mb)
        vb, cue = entry["voiceBundleName"], entry.get("voice") or f"cue_{entry['id']}"
        v_hash, safe_cue = _sha1_12(f"{vb}|{cue}"), sanitize_filename(cue)
        wav_rel, lip_rel = f"voices/{v_hash}/{safe_cue}.wav", f"voices/{v_hash}/{safe_cue}.lipsync.json"
        return {
            "model_bundle": mb, "motion_bundle": entry["motionBundleName"], "voice_bundle": vb,
            "m_hash": m_hash, "m_rel": m_rel, "m_dir": m_dir, "cue": cue, "wav_rel": wav_rel, "lip_rel": lip_rel,
            "wav_path": self.unpacked_dir / wav_rel, "lip_path": self.unpacked_dir / lip_rel,
            "ready_path": self.unpacked_dir / "entries" / f"{entry['id']}_{m_hash}.ready",
        }

    @staticmethod
    def _motion_candidates_for(entry: dict[str, Any], sources: SourceManager | None = None) -> list[str]:
        mb = entry.get("motionBundleName") or ""
        cands = list(dict.fromkeys(c for c in (mb, *(entry.get("motionBundleFallbacks") or [])) if c))
        if mb.startswith("live2d/motion/") and mb.endswith("_motion_base"):
            stem = mb[len("live2d/motion/") : -len("_motion_base")]
            alt = f"live2d/motion/{stem[3:] if stem.startswith('v2_') else f'v2_{stem}'}_motion_base"
            if alt not in cands and (sources is None or sources.bundle_exists(alt)):
                cands.append(alt)
        return cands

    def _entry_voice_keys(self, entry: dict[str, Any]) -> tuple[str, str, str]:
        eid = int(entry["id"])
        if cached := self._entry_keys_cache.get(eid):
            return cached
        cue = entry.get("voice") or f"cue_{eid}"
        keys = self._entry_keys_cache[eid] = (cue, _sha1_12(f"{entry['voiceBundleName']}|{cue}"), sanitize_filename(cue))
        return keys

    def _batch_cached_entry_ids(self, entries: list[dict[str, Any]]) -> list[int]:
        if not entries:
            return []
        ready_files = _scandir_names(self.unpacked_dir / "entries")
        voice_dirs = _scandir_names(self.unpacked_dir / "voices", dirs=True)
        model_dirs = _scandir_names(self.unpacked_dir / "models", dirs=True)
        motion_dirs = _scandir_names(self.unpacked_dir / "motions", dirs=True)
        model_ok, clips_cache, voices_cache, motions_cache, cached_ids = {}, {}, {}, {}, []

        for e in entries:
            mb = e["modelBundleName"]
            m_hash, _m_rel, m_dir = self._model_loc(mb)
            if (ok := model_ok.get(m_hash)) is None:
                ok = model_ok[m_hash] = (m_dir.name in model_dirs) and (m_dir / "model.model3.json").is_file() and (m_dir / "targets.json").is_file()
            if not ok:
                continue
            eid = int(e["id"])
            _cue, v_hash, safe_cue = self._entry_voice_keys(e)
            if v_hash not in voice_dirs:
                continue
            if f"{eid}_{m_hash}.ready" in ready_files:
                cached_ids.append(eid)
                continue
            vfiles = voices_cache.setdefault(v_hash, _scandir_names(self.unpacked_dir / "voices" / v_hash))
            if f"{safe_cue}.wav" not in vfiles or f"{safe_cue}.lipsync.json" not in vfiles:
                continue
            emb = clips_cache.setdefault(m_hash, _scandir_names(m_dir / "clips"))
            mcands = self._motion_candidates_for(e)

            def clip_ok(clip_name: str, kind: str) -> bool:
                if not clip_name:
                    return True
                sc = sanitize_filename(clip_name.lower())
                if f"{sc}.motion3.json" in emb:
                    return True
                for cand in (*mcands, mb):
                    mo_hash = self._mo_hash(cand, m_hash)
                    if mo_hash not in motion_dirs:
                        continue
                    mfiles = motions_cache.setdefault(mo_hash, _scandir_names(self.unpacked_dir / "motions" / mo_hash))
                    fname = f"{kind}_{sc}.motion3.json"
                    if fname in mfiles and (self.unpacked_dir / "motions" / mo_hash / fname).stat().st_size > 20:
                        return True
                return False

            if clip_ok(e.get("motion") or "", "body") and clip_ok(e.get("expression") or "", "face"):
                cached_ids.append(eid)
        return cached_ids

    def is_entry_prepared(self, entry: dict[str, Any]) -> bool:
        return bool(self._batch_cached_entry_ids([entry]))

    def group_cache_status(self, group_key: str) -> dict[str, Any]:
        with self.lock:
            group = self.groups_by_key.get(group_key)
        if not group:
            raise KeyError(f"找不到指定的语音分组 {group_key}")
        entries = group.get("entries") or []
        cached_ids = self._batch_cached_entry_ids(entries)
        return {"groupKey": group_key, "total": len(entries), "cachedCount": len(cached_ids), "cachedEntryIds": cached_ids}

    def _build_prepared_response(
        self,
        entry: dict[str, Any],
        mb: str,
        m_rel: str,
        motion_rel: str | None,
        expr_rel: str | None,
        wav_rel: str,
        wav_path: Path,
        lip_sync: Any,
        bg_rel: str | None,
    ) -> dict[str, Any]:
        return {
            "entry": entry,
            "modelBundle": mb,
            "modelUrl": f"/api/assets/{m_rel}/model.model3.json?token={self.token}",
            "motionUrl": f"/api/assets/{motion_rel}?token={self.token}" if motion_rel else None,
            "expressionUrl": f"/api/assets/{expr_rel}?token={self.token}" if expr_rel else None,
            "voiceUrl": f"/api/assets/{wav_rel}?token={self.token}",
            "voicePath": str(wav_path),
            "lipSync": lip_sync,
            "bgUrl": f"/api/assets/{bg_rel}?token={self.token}" if bg_rel else None,
        }

    def _prepared_assets_valid(
        self,
        paths: dict[str, Any],
        motion_rel: Any,
        expr_rel: Any,
        bg_rel: Any,
        bg_bundle: str | None,
        sources: SourceManager,
    ) -> bool:
        if not ((paths["m_dir"] / "model.model3.json").is_file() and paths["wav_path"].is_file() and paths["lip_path"].is_file()):
            return False
        for rel in (motion_rel, expr_rel, bg_rel):
            if rel is not None:
                if not isinstance(rel, str) or not (p := self._safe_asset_path(rel)) or not p.is_file():
                    return False
        if bg_rel is None:
            cands = [bg_bundle] if bg_bundle else DEFAULT_BG_CANDIDATES
            if any(sources.bundle_exists(c) for c in cands if c):
                return False
        return True

    def prepare_entry(self, entry_id: int, costume_bundle: str | None = None, bg_bundle: str | None = None) -> dict[str, Any]:
        with self.lock:
            entry, sources = self.entries_by_id.get(entry_id), self.sources
        if not entry:
            raise KeyError(f"找不到语音条目 {entry_id}")

        paths = self.entry_paths(entry, costume_bundle=costume_bundle)
        mb, vb, m_hash, m_rel, m_dir = paths["model_bundle"], paths["voice_bundle"], paths["m_hash"], paths["m_rel"], paths["m_dir"]
        cache_key = (entry_id, mb, bg_bundle or "")

        with self._prepared_lock:
            cached = self._prepared_cache.get(cache_key)
        if cached and self._prepared_assets_valid(paths, cached["motion_rel"], cached["expr_rel"], cached["bg_rel"], bg_bundle, sources):
            return dict(cached["response"], entry=entry)

        if bg_bundle is None and paths["ready_path"].is_file():
            try:
                meta = json.loads(paths["ready_path"].read_text(encoding="utf-8"))
            except Exception:
                meta = None
            if (
                isinstance(meta, dict)
                and meta.get("v") == 1
                and meta.get("motion") == (entry.get("motion") or "")
                and meta.get("expression") == (entry.get("expression") or "")
                and meta.get("voiceBundle") == vb
                and meta.get("cue") == paths["cue"]
                and self._prepared_assets_valid(paths, meta.get("motionRel"), meta.get("exprRel"), meta.get("bgRel"), None, sources)
            ):
                try:
                    lip_sync = json.loads(paths["lip_path"].read_text(encoding="utf-8"))
                    response = self._build_prepared_response(
                        entry, mb, m_rel, meta.get("motionRel"), meta.get("exprRel"),
                        paths["wav_rel"], paths["wav_path"], lip_sync, meta.get("bgRel"),
                    )
                    with self._prepared_lock:
                        self._prepared_cache[cache_key] = {
                            "motion_rel": meta.get("motionRel"),
                            "expr_rel": meta.get("exprRel"),
                            "bg_rel": meta.get("bgRel"),
                            "response": response,
                        }
                    return dict(response)
                except Exception:
                    pass

        bytes_cache: dict[str, bytes] = {}
        get_bytes = lambda bn: bytes_cache.setdefault(bn, sources.get_bundle_bytes(bn))
        targets_path = m_dir / "targets.json"
        targets_cache: list[Any] = []
        if not ((m_dir / "model.model3.json").is_file() and targets_path.is_file()):
            targets_cache.append(unpack_live2d_model(get_bytes(mb), mb, m_dir)["targets"])

        def get_targets() -> Any:
            if not targets_cache:
                targets_cache.append(json.loads(targets_path.read_text(encoding="utf-8")))
            return targets_cache[0]

        mcands = self._motion_candidates_for(entry, sources=sources)

        def resolve_clip(clip_name: str, kind: str) -> str | None:
            if not clip_name:
                return None
            sc = sanitize_filename(clip_name.lower())
            if (self.unpacked_dir / (emb_rel := f"{m_rel}/clips/{sc}.motion3.json")).is_file():
                return emb_rel
            candidates = [(cand, rel, self.unpacked_dir / rel) for cand in (*mcands, mb) for rel in (self._clip_rel(cand, m_hash, kind, sc),)]
            for _cand, rel, out in candidates:
                if out.is_file() and out.stat().st_size > 20:
                    return rel
            targets = get_targets()
            for cand, rel, out in candidates:
                try:
                    if unpack_motion_clip(get_bytes(cand), cand, clip_name, targets, out) is not None:
                        return rel
                except Exception:
                    if cand == mb:
                        raise
            return None

        motion_rel = resolve_clip(entry.get("motion") or "", "body")
        expr_rel = resolve_clip(entry.get("expression") or "", "face")
        if motion_rel is None:
            fb_candidates = [
                (cand, fb_rel, self.unpacked_dir / fb_rel)
                for cand in mcands
                for fb_rel in (f"motions/{self._mo_hash(cand, m_hash)}/body__fallback_idle.motion3.json",)
            ]
            for _cand, fb_rel, fb_path in fb_candidates:
                if fb_path.is_file() and fb_path.stat().st_size > 20:
                    motion_rel = fb_rel
                    break
            if motion_rel is None:
                targets = get_targets()
                for cand, fb_rel, fb_path in fb_candidates:
                    try:
                        if unpack_fallback_idle_clip(get_bytes(cand), cand, targets, fb_path) is not None:
                            motion_rel = fb_rel
                            break
                    except Exception:
                        continue

        wav_path, lip_path = paths["wav_path"], paths["lip_path"]
        voice_res = (
            {"wav": str(wav_path), "lipSync": json.loads(lip_path.read_text(encoding="utf-8"))}
            if wav_path.is_file() and lip_path.is_file()
            else unpack_voice_cue(sources.get_bundle_bytes(vb), vb, paths["cue"], wav_path, lip_path)
        )
        bg_rel = None
        for cand in ([bg_bundle] if bg_bundle else DEFAULT_BG_CANDIDATES):
            if not cand:
                continue
            try:
                cand_rel = self._bg_rel(cand)
                cand_path = self.unpacked_dir / cand_rel
                if not (cand_path.is_file() and cand_path.stat().st_size > 100):
                    if not sources.bundle_exists(cand):
                        continue
                    unpack_background_texture(sources.get_bundle_bytes(cand), cand, cand_path)
                bg_rel = cand_rel
                break
            except Exception:
                continue

        if bg_bundle is None:
            try:
                ready_meta = {
                    "v": 1,
                    "motion": entry.get("motion") or "",
                    "expression": entry.get("expression") or "",
                    "voiceBundle": vb,
                    "cue": paths["cue"],
                    "motionRel": motion_rel,
                    "exprRel": expr_rel,
                    "bgRel": bg_rel,
                }
                _write_bytes_atomic(paths["ready_path"], json.dumps(ready_meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
            except Exception:
                pass

        response = self._build_prepared_response(
            entry, mb, m_rel, motion_rel, expr_rel,
            paths["wav_rel"], paths["wav_path"], voice_res["lipSync"], bg_rel,
        )
        with self._prepared_lock:
            self._prepared_cache[cache_key] = {
                "motion_rel": motion_rel,
                "expr_rel": expr_rel,
                "bg_rel": bg_rel,
                "response": response,
            }
        return dict(response)

    @staticmethod
    def _snapshot_prefetch_job(job: dict[str, Any]) -> dict[str, Any]:
        snap = {k: job[k] for k in ("jobId", "groupKey", "status", "stage", "total", "completed", "failed", "bundlesTotal", "bundlesDone", "currentLabel")}
        snap["cachedEntryIds"], snap["errors"] = list(job["cachedEntryIds"]), list(job["errors"])
        return snap

    def _update_job(self, job: dict[str, Any], error: str | None = None, **fields: Any) -> None:
        with self._prefetch_lock:
            job.update(fields)
            if error and len(job["errors"]) < 20:
                job["errors"].append(error)

    def start_prepare_group(self, group_key: str) -> dict[str, Any]:
        with self.lock:
            group, sources = self.groups_by_key.get(group_key), self.sources
        if not group:
            raise KeyError(f"找不到指定的语音分组 {group_key}")
        self.cancel_prepare_group()

        entries = list(group.get("entries") or [])
        already_cached = self._batch_cached_entry_ids(entries)
        cached_set = set(already_cached)
        uncached = [e for e in entries if int(e["id"]) not in cached_set]
        job_id, cancel_ev = uuid.uuid4().hex[:12], threading.Event()
        job: dict[str, Any] = {
            "jobId": job_id, "groupKey": group_key, "status": "done" if not uncached else "running",
            "stage": "done" if not uncached else "downloading", "total": len(entries),
            "completed": len(entries) if not uncached else len(already_cached), "failed": 0,
            "bundlesTotal": 0, "bundlesDone": 0, "currentLabel": "", "cachedEntryIds": already_cached,
            "errors": [], "_cancel": cancel_ev, "_thread": None,
        }
        if not uncached:
            with self._prefetch_lock:
                self._prefetch_jobs[job_id] = job
            return self._snapshot_prefetch_job(job)

        def worker() -> None:
            try:
                plan = [(e, self.entry_paths(e)) for e in uncached]
                needed, seen_b = [], set()
                add_b = lambda bn: (bn and bn not in seen_b and sources.bundle_exists(bn) and (seen_b.add(bn), needed.append(bn)))

                def pending_clips(e: dict[str, Any], p: dict[str, Any]):
                    for cname, kind in ((e.get("motion") or "", "body"), (e.get("expression") or "", "face")):
                        if cname and not (p["m_dir"] / "clips" / f"{(sc := sanitize_filename(cname.lower()))}.motion3.json").is_file():
                            out = self.unpacked_dir / self._clip_rel(p["motion_bundle"], p["m_hash"], kind, sc)
                            if not (out.is_file() and out.stat().st_size > 20):
                                yield cname, out

                for e, p in plan:
                    if not ((p["m_dir"] / "model.model3.json").is_file() and (p["m_dir"] / "targets.json").is_file()):
                        add_b(p["model_bundle"])
                    if not (p["wav_path"].is_file() and p["lip_path"].is_file()):
                        add_b(p["voice_bundle"])
                    if next(pending_clips(e, p), None) is not None:
                        add_b(p["motion_bundle"])

                bg_cand = next((c for c in DEFAULT_BG_CANDIDATES if ((self.unpacked_dir / self._bg_rel(c)).is_file() and (self.unpacked_dir / self._bg_rel(c)).stat().st_size > 100) or sources.bundle_exists(c)), None)
                if bg_cand and not (self.unpacked_dir / self._bg_rel(bg_cand)).is_file():
                    add_b(bg_cand)

                missing = [b for b in needed if not sources.is_bundle_cached_locally(b)]
                self._update_job(job, bundlesTotal=len(missing))
                if missing and not cancel_ev.is_set():
                    with ThreadPoolExecutor(max_workers=8) as pool:
                        futs = {pool.submit(sources.get_bundle_bytes, b): b for b in missing}
                        for fut in as_completed(futs):
                            if cancel_ev.is_set():
                                break
                            try:
                                fut.result()
                            except Exception as exc:
                                self._update_job(job, error=f"{futs[fut]}: {exc}")
                            finally:
                                with self._prefetch_lock:
                                    job["bundlesDone"] += 1

                if cancel_ev.is_set():
                    return self._update_job(job, status="cancelled", stage="cancelled", currentLabel="")

                self._update_job(job, stage="unpacking")
                if bg_cand and not cancel_ev.is_set():
                    try:
                        bg_path = self.unpacked_dir / self._bg_rel(bg_cand)
                        if not (bg_path.is_file() and bg_path.stat().st_size > 100):
                            unpack_background_texture(sources.get_bundle_bytes(bg_cand), bg_cand, bg_path)
                    except Exception:
                        pass

                model_targets, voices_by_b, clips_by_b = {}, {}, {}
                for e, p in plan:
                    if cancel_ev.is_set():
                        break
                    mb, m_dir = p["model_bundle"], p["m_dir"]
                    if mb not in model_targets:
                        tp = m_dir / "targets.json"
                        try:
                            model_targets[mb] = json.loads(tp.read_text(encoding="utf-8")) if (m_dir / "model.model3.json").is_file() and tp.is_file() else unpack_live2d_model(sources.get_bundle_bytes(mb), mb, m_dir)["targets"]
                        except Exception:
                            model_targets[mb] = {}
                    if not (p["wav_path"].is_file() and p["lip_path"].is_file()):
                        voices_by_b.setdefault(p["voice_bundle"], []).append((p["cue"], p["wav_path"], p["lip_path"]))
                    if targets := model_targets.get(mb):
                        for cname, out in pending_clips(e, p):
                            clips_by_b.setdefault(p["motion_bundle"], []).append((cname, targets, out))

                for fn, grouped in ((unpack_voice_cues_batch, voices_by_b), (unpack_motion_clips_batch, clips_by_b)):
                    for bname, reqs in grouped.items():
                        if not cancel_ev.is_set():
                            try:
                                fn(sources.get_bundle_bytes(bname), bname, reqs)
                            except Exception:
                                pass

                for e in uncached:
                    if cancel_ev.is_set():
                        break
                    eid, label = int(e["id"]), e.get("speakerLabel") or e.get("characterName") or str(e["id"])
                    self._update_job(job, currentLabel=label)
                    try:
                        self.prepare_entry(eid)
                        with self._prefetch_lock:
                            if eid not in job["cachedEntryIds"]:
                                job["cachedEntryIds"].append(eid)
                            job["completed"] += 1
                    except Exception as exc:
                        with self._prefetch_lock:
                            job["failed"] += 1
                        self._update_job(job, error=f"{label}: {exc}")

                final = "cancelled" if cancel_ev.is_set() else "done"
                self._update_job(job, status=final, stage=final, currentLabel="")
            except Exception as exc:
                final = "cancelled" if cancel_ev.is_set() else "error"
                self._update_job(job, error=str(exc), status=final, stage=final, currentLabel="")

        th = threading.Thread(target=worker, daemon=True)
        job["_thread"] = th
        with self._prefetch_lock:
            self._prefetch_jobs[job_id] = job
        th.start()
        return self._snapshot_prefetch_job(job)

    def get_prepare_group_status(self, job_id: str) -> dict[str, Any]:
        with self._prefetch_lock:
            if not (job := self._prefetch_jobs.get(job_id)):
                raise KeyError(f"找不到批量下载任务 {job_id}")
            return self._snapshot_prefetch_job(job)

    def cancel_prepare_group(self, job_id: str | None = None, wait: bool = False) -> dict[str, Any]:
        threads: list[threading.Thread] = []
        with self._prefetch_lock:
            targets = [self._prefetch_jobs[job_id]] if job_id and job_id in self._prefetch_jobs else list(self._prefetch_jobs.values())
            for job in targets:
                job["_cancel"].set()
                if job["status"] == "running":
                    job.update(status="cancelled", stage="cancelled", currentLabel="")
                if (th := job.get("_thread")) is not None and th.is_alive():
                    threads.append(th)
        if wait:
            for th in threads:
                th.join(timeout=2.0)
        return {"ok": True}


def make_handler(state: VoiceAppState, server_ref: list[ThreadingHTTPServer] | None = None):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        log_message = lambda *_args: None  # noqa: E731

        def _send_cors(self):
            if (origin := (self.headers.get("Origin") or "").strip()) in ALLOWED_ORIGINS:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-AllegroVoice-Token, X-SekaiVoice-Token, X-Frame-Count")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

        def _send_bytes(self, code: int, data: bytes, content_type: str, cache: str = "no-store"):
            self.send_response(code)
            self._send_cors()
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", cache)
            self.end_headers()
            self.wfile.write(data)

        def _send_json(self, code: int, obj: Any):
            self._send_bytes(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def _read_body(self, max_bytes: int = 128 * 1024 * 1024) -> bytes:
            if not (raw_len := self.headers.get("Content-Length")):
                return b""
            try:
                length = int(raw_len)
            except ValueError as exc:
                raise BadRequestError("请求头 Content-Length 无效") from exc
            if length < 0 or length > max_bytes:
                raise BadRequestError("请求体大小超出允许范围")
            chunks, remaining = [], length
            while remaining > 0:
                if not (chunk := self.rfile.read(remaining)):
                    raise BadRequestError("请求体读取不完整")
                chunks.append(chunk)
                remaining -= len(chunk)
            return b"".join(chunks)

        def _read_json_obj(self) -> dict[str, Any]:
            body = self._read_body(8 * 1024 * 1024)
            try:
                payload = json.loads(body.decode("utf-8")) if body else {}
            except ValueError as exc:
                raise BadRequestError("请求体 JSON 格式无效") from exc
            if not isinstance(payload, dict):
                raise BadRequestError("请求体必须为 JSON 对象")
            return payload

        def do_OPTIONS(self):
            self.send_response(204)
            self._send_cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def _run_authed(self, fn):
            parsed = urlsplit(self.path)
            qs = parse_qs(parsed.query)
            tokens = (self.headers.get("X-AllegroVoice-Token", ""), self.headers.get("X-SekaiVoice-Token", ""), (qs.get("token") or [""])[0])
            if not any(t and secrets.compare_digest(t, state.token) for t in tokens):
                return self._send_json(401, {"ok": False, "error": "本地服务未授权"})
            try:
                return fn(parsed.path, qs)
            except BadRequestError as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})
            except KeyError as exc:
                return self._send_json(404, {"ok": False, "error": str(exc)})
            except Exception as exc:
                return self._send_json(500, {"ok": False, "error": str(exc)})

        def do_GET(self):
            if urlsplit(self.path).path == "/api/health":
                with state.lock:
                    return self._send_json(200, {"ok": True, "ready": bool(state.sources.master.get("systemLive2ds"))})

            def handle(path: str, qs: dict[str, list[str]]):
                if path == "/api/status":
                    return self._send_json(200, {"ok": True, "status": state.status_dict()})
                if path == "/api/catalog":
                    with state.lock:
                        cat = dict(state.catalog_cache)
                    return self._send_json(200, {"ok": True, **cat, "status": state.status_dict()})
                if path == "/api/group-cache-status":
                    if not (gk := (qs.get("groupKey") or [""])[0]):
                        raise BadRequestError("缺少分组标识")
                    return self._send_json(200, {"ok": True, **state.group_cache_status(gk)})
                if path == "/api/prepare-group/status":
                    if not (jid := (qs.get("jobId") or [""])[0]):
                        raise BadRequestError("缺少任务编号")
                    return self._send_json(200, {"ok": True, **state.get_prepare_group_status(jid)})
                if path.startswith("/api/assets/"):
                    target = state._safe_asset_path(path[len("/api/assets/") :])
                    if not target or not target.is_file():
                        raise KeyError("找不到请求的资源文件")
                    ctype = EXTRA_MIME.get(target.suffix.lower()) or mimetypes.guess_type(str(target))[0] or "application/octet-stream"
                    return self._send_bytes(200, target.read_bytes(), ctype, cache="no-cache")
                raise KeyError("接口不存在")

            self._run_authed(handle)

        def do_POST(self):
            def handle(path: str, _qs: dict[str, list[str]]):
                if path == "/api/shutdown":
                    state.cancel_prepare_group()
                    state.exporter.cancel_all()
                    self._send_json(200, {"ok": True})
                    if server_ref and server_ref[0]:
                        threading.Thread(target=server_ref[0].shutdown, daemon=True).start()
                    return
                if path.startswith("/api/export/frames/"):
                    try:
                        fc = int(self.headers.get("X-Frame-Count", "0"))
                    except ValueError as exc:
                        raise BadRequestError("请求头 X-Frame-Count 无效") from exc
                    return self._send_json(200, {"ok": True, **state.exporter.write_frames(path[len("/api/export/frames/") :].strip("/"), self._read_body(256 * 1024 * 1024), fc)})

                p = self._read_json_obj()
                if path == "/api/check-voices":
                    with state.lock:
                        return self._send_json(200, {"ok": True, "count": state.sources.check_voice_updates(force=bool(p.get("force")))})
                if path == "/api/sync":
                    state.cancel_prepare_group(wait=True)
                    with state.lock:
                        updated = state.sources.clone_for_sync(local_server_dir=Path(p["localServerDir"]) if p.get("localServerDir") else None)
                        if (p.get("mode") or updated.mode) == "local":
                            updated.sync_local_server()
                        elif not (bool(p.get("useCache", False)) and updated.load_cached_public()):
                            updated.sync_public()
                        cat = state.rebuild_catalog(updated)
                    return self._send_json(200, {"ok": True, "status": state.status_dict(), **cat})
                if path == "/api/prepare-entry":
                    return self._send_json(200, {"ok": True, **state.prepare_entry(int(p["entryId"]), costume_bundle=p.get("costumeBundle"), bg_bundle=p.get("bgBundle"))})
                if path == "/api/prepare-group/start":
                    if not (gk := str(p.get("groupKey") or "")):
                        raise BadRequestError("缺少分组标识")
                    return self._send_json(200, {"ok": True, **state.start_prepare_group(gk)})
                if path == "/api/prepare-group/cancel" or path.startswith("/api/prepare-group/cancel/"):
                    jid = path[len("/api/prepare-group/cancel/") :].strip("/") if path.startswith("/api/prepare-group/cancel/") else p.get("jobId")
                    return self._send_json(200, state.cancel_prepare_group(str(jid) if jid else None))
                if path == "/api/export/start":
                    res = state.exporter.start(
                        width=int(p["width"]), height=int(p["height"]), fps=int(p.get("fps", 60)), fmt=str(p["format"]),
                        audio_path=state.validate_audio_path(str(p.get("audioPath") or "")), output_path=p["outputPath"],
                        duration_sec=float(p["durationSec"]), vflip=bool(p.get("vflip", True)),
                        hardware=bool(p.get("hardware", True)), encoded=bool(p.get("encoded", False)),
                    )
                    return self._send_json(200, {"ok": True, **res})
                if path.startswith("/api/export/finish/"):
                    return self._send_json(200, state.exporter.finish(path[len("/api/export/finish/") :].strip("/")))
                if path.startswith("/api/export/cancel/"):
                    return self._send_json(200, state.exporter.cancel(path[len("/api/export/cancel/") :].strip("/")))
                if path == "/api/export/group-text":
                    with state.lock:
                        group = state.groups_by_key.get(str(p["groupKey"]))
                    if not group:
                        raise KeyError("找不到指定的语音分组")
                    txt_p, json_p = export_group_text(group, str(p["outputDir"]))
                    return self._send_json(200, {"ok": True, "txtPath": str(txt_p), "jsonPath": str(json_p)})
                raise KeyError("接口不存在")

            self._run_authed(handle)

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
        import cridecoder, cryptography, msgpack, unity_rs  # noqa: F401
        print(json.dumps({"ok": True, "ffmpeg": probe_ffmpeg(ffmpeg_path)}, ensure_ascii=False))
        return 0

    token = os.environ.get("ALLEGRO_VOICE_TOKEN") or args.token or secrets.token_hex(24)
    state = VoiceAppState(Path(args.cache_dir), Path(args.local_server_dir) if args.local_server_dir else None, token, ffmpeg_path=ffmpeg_path)
    atexit.register(state.cancel_prepare_group)
    atexit.register(state.exporter.cancel_all)
    server_ref: list[ThreadingHTTPServer] = []
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(state, server_ref))
    server_ref.append(server)
    print("READY " + json.dumps({"port": server.server_address[1], "pid": os.getpid()}), flush=True)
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
