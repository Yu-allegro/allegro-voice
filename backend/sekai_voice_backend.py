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
    unpack_background_texture,
    unpack_fallback_idle_clip,
    unpack_live2d_model,
    unpack_motion_clip,
    unpack_voice_cue,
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
        self.catalog_cache: dict[str, Any] = {}
        self.entries_by_id: dict[int, dict[str, Any]] = {}
        self.groups_by_key: dict[str, dict[str, Any]] = {}
        self.lock = threading.Lock()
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

        model_bundle = (costume_bundle or entry["modelBundleName"]).strip()
        motion_bundle = entry["motionBundleName"]
        voice_bundle = entry["voiceBundleName"]

        # 1. Model
        m_hash = hashlib.sha1(model_bundle.encode()).hexdigest()[:12]
        m_rel = f"models/{sanitize_filename(Path(model_bundle).name)}_{m_hash}"
        m_dir = self.unpacked_dir / m_rel
        m_bytes = sources.get_bundle_bytes(model_bundle)
        model_info = unpack_live2d_model(m_bytes, model_bundle, m_dir)
        targets = model_info["targets"]

        # 2. Motion & Expression (search primary + v2/v1 fallback motion bundles, then model bundle)
        motion_candidates: list[str] = []
        for cand in [motion_bundle, *(entry.get("motionBundleFallbacks") or [])]:
            if cand and cand not in motion_candidates:
                motion_candidates.append(cand)
        if motion_bundle.startswith("live2d/motion/") and motion_bundle.endswith("_motion_base"):
            stem = motion_bundle[len("live2d/motion/"):-len("_motion_base")]
            alt_stem = stem[3:] if stem.startswith("v2_") else f"v2_{stem}"
            alt_bundle = f"live2d/motion/{alt_stem}_motion_base"
            if alt_bundle not in motion_candidates and sources.bundle_exists(alt_bundle):
                motion_candidates.append(alt_bundle)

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
                if out_path.is_file():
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
            res = unpack_motion_clip(m_bytes, model_bundle, clip_name, targets, self.unpacked_dir / fb_rel)
            return fb_rel if res is not None else None

        motion_rel = resolve_clip(entry.get("motion") or "", "body")
        expr_rel = resolve_clip(entry.get("expression") or "", "face")

        # Anti-A-pose safety net: never leave character without a body pose when a motion bundle exists
        if motion_rel is None:
            for cand_bundle in motion_candidates:
                mo_hash = hashlib.sha1(f"{cand_bundle}|{m_hash}".encode()).hexdigest()[:12]
                fb_rel = f"motions/{mo_hash}/body__fallback_idle.motion3.json"
                fb_path = self.unpacked_dir / fb_rel
                if fb_path.is_file():
                    motion_rel = fb_rel
                    break
                try:
                    mo_bytes = get_cached_bundle_bytes(cand_bundle)
                    if unpack_fallback_idle_clip(mo_bytes, cand_bundle, targets, fb_path) is not None:
                        motion_rel = fb_rel
                        break
                except Exception:
                    continue

        # 3. Voice WAV + LipSync
        cue = entry.get("voice") or f"cue_{entry_id}"
        v_hash = hashlib.sha1(f"{voice_bundle}|{cue}".encode()).hexdigest()[:12]
        wav_rel = f"voices/{v_hash}/{sanitize_filename(cue)}.wav"
        lip_rel = f"voices/{v_hash}/{sanitize_filename(cue)}.lipsync.json"
        v_bytes = sources.get_bundle_bytes(voice_bundle)
        voice_res = unpack_voice_cue(
            v_bytes,
            voice_bundle,
            cue,
            self.unpacked_dir / wav_rel,
            self.unpacked_dir / lip_rel,
        )

        # 4. Default HD Shibuya background (best-effort; frontend falls back to bundled bg_sekai.png)
        bg_rel = None
        bg_candidates = [bg_bundle] if bg_bundle else ["area/common_bg", "worldmap/background/area1", "character_archive/bg_area_small"]
        for cand in bg_candidates:
            if not cand:
                continue
            try:
                if not sources.bundle_exists(cand):
                    continue
                b_hash = hashlib.sha1(cand.encode()).hexdigest()[:10]
                cand_rel = f"backgrounds/{sanitize_filename(Path(cand).name)}_{b_hash}.png"
                b_bytes = sources.get_bundle_bytes(cand)
                unpack_background_texture(b_bytes, cand, self.unpacked_dir / cand_rel)
                bg_rel = cand_rel
                break
            except Exception:
                continue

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
                    with state.lock:
                        local_override = Path(payload["localServerDir"]) if payload.get("localServerDir") else None
                        updated = state.sources.clone_for_sync(local_server_dir=local_override)
                        mode = payload.get("mode") or updated.mode
                        if mode == "local":
                            updated.sync_local_server()
                        else:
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
