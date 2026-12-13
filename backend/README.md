# Python Loopback Backend Blueprint (`backend`)

## System Overview

Local Python 3 HTTP loopback server (`127.0.0.1`, ephemeral port) supplying PJSK masterdata synchronization, voice catalog grouping & dialogue text export, Unity AssetBundle / Live2D Cubism / CRI ACB unpacking (`unity_rs` & `cridecoder`), 60fps WAV RMS lip-sync envelope extraction, and streaming FFmpeg video encoding (MP4 H.264, transparent WebM VP9, and transparent MOV ProRes 4444).

## Local Interface & Invariants

### HTTP Server & App State (`sekai_voice_backend.py`)

- CLI entrypoint: `main(argv=None) -> int` accepting `--port <int=0>`, `--token <str>`, `--cache-dir <path>`, `--local-server-dir <path>`, `--ffmpeg-path <path>`, `--self-test`. Reads `ALLEGRO_VOICE_TOKEN` from environment when provided and prints `READY {"port":<int>,"pid":<int>}` to stdout once bound to `127.0.0.1`.
- State coordinator: `VoiceAppState(cache_dir, local_server_dir, token, ffmpeg_path=None)` with `rebuild_catalog(updated=None)`, `status_dict()`, `validate_audio_path(audio_path)`, `prepare_entry(entry_id, costume_bundle=None, bg_bundle=None)`, `group_cache_status(group_key)`, `start_prepare_group(group_key)`, `get_prepare_group_status(job_id)`, and `cancel_prepare_group(job_id=None)`.
- HTTP API (`make_handler(state, server_ref=None)`):
  - `OPTIONS *` -> `204` CORS preflight (restricted to `ALLOWED_ORIGINS`: `app://local`, `http://localhost:5178`, `http://127.0.0.1:5178`; headers `Content-Type, X-AllegroVoice-Token, X-SekaiVoice-Token, X-Frame-Count`).
  - `GET /api/health` (unauthenticated) -> `{ ok: true, ready }`.
  - Authenticated routes (require `X-AllegroVoice-Token`, `X-SekaiVoice-Token`, or `?token=` query parameter verified with `secrets.compare_digest`, else `401`):
    - `GET /api/status` -> `{ ok: true, status }` (includes `ffmpegAvailable` and `ffmpegPath`).
    - `GET /api/catalog` -> `{ ok: true, birthdayGroups, otherGroups, costumesByChar, status }`
    - `GET /api/group-cache-status?groupKey=<key>` -> `{ ok: true, groupKey, total, cachedCount, cachedEntryIds }`
    - `GET /api/prepare-group/status?jobId=<id>` -> `{ ok: true, jobId, groupKey, status, stage, total, completed, failed, bundlesTotal, bundlesDone, currentLabel, cachedEntryIds, errors }`
    - `GET /api/assets/<rel>` -> serves unpacked model/motion/voice/background files strictly inside `<cache_dir>/unpacked/`.
    - `POST /api/shutdown` -> cancels active prefetch/export jobs and stops the loopback HTTP server.
    - `POST /api/check-voices` (`{ force?: bool }`) -> `{ ok: true, count }`
    - `POST /api/sync` (`{ mode?: "public"|"local", localServerDir?: str, useCache?: bool }`) -> `{ ok: true, status, ...catalog }`
    - `POST /api/prepare-entry` (`{ entryId, costumeBundle?, bgBundle? }`) -> `{ ok: true, entry, modelBundle, modelUrl, motionUrl, expressionUrl, voiceUrl, voicePath, lipSync, bgUrl }`
    - `POST /api/prepare-group/start` (`{ groupKey }`) -> `{ ok: true, ...jobStatus }`
    - `POST /api/prepare-group/cancel` (`{ jobId? }`) / `POST /api/prepare-group/cancel/<job_id>` -> `{ ok: true }`
    - `POST /api/export/start` (`{ width, height, fps=60, format, audioPath, outputPath, durationSec, vflip=true, hardware=true, encoded=false }`) -> `{ ok: true, jobId, outputPath, encoder }` (`audioPath` must resolve inside `<cache_dir>/unpacked/`).
    - `POST /api/export/frames/<job_id>` (binary body up to 256 MiB; optional `X-Frame-Count` header) -> `{ ok: true, framesWritten }`
    - `POST /api/export/finish/<job_id>` -> `{ ok: true, outputPath, bytes, frames, elapsedSec }`
    - `POST /api/export/cancel/<job_id>` -> `{ ok: true }`
    - `POST /api/export/group-text` (`{ groupKey, outputDir }`) -> `{ ok: true, txtPath, jsonPath }`

### Core Backend Modules

- **`catalog.py`**: `sanitize_filename`, `resolve_char_asset_name`, `resolve_motion_bundle_candidates`, `resolve_default_model_bundle`, `build_costumes_by_character`, `build_catalog`, `export_group_text` (writes `<group_key>.txt` and `<group_key>.json`).
- **`sources.py`**: `SourceManager(cache_dir, local_server_dir=None)` exposing `has_local_server`, `clone_for_sync`, `load_cached`, `load_cached_public`, `check_voice_updates`, `sync_public`, `sync_local_server`, `bundle_exists`, `is_bundle_cached_locally`, `get_bundle_bytes` (with per-bundle lock and Keep-Alive HTTPS), `status`, and lazy property `local_reusable`.
- **`unpacker.py`**: `UNITY_VERSION = "2022.3.62f2"`, `parse_moc3_ids`, `unpack_live2d_model`, `unpack_motion_clip`, `unpack_motion_clips_batch`, `unpack_fallback_idle_clip`, `compute_wav_lipsync`, `unpack_voice_cue`, `unpack_voice_cues_batch`, `unpack_background_texture` (all guarded by per-path locks and atomic file replacements).
- **`exporter.py`**: `find_ffmpeg`, `probe_ffmpeg`, `choose_h264` (`@lru_cache(maxsize=16)`), `H264_OPTIONS`, `ExportJob`, `ExportManager` (`start`, `write_frames`, `finish`, `cancel`, `cancel_all`).
- **`pjsk_crypto.py`**: PJSK JP AES-128-CBC + PKCS7 + MessagePack helpers (`decrypt_aes_cbc`, `encrypt_aes_cbc`, `decode_packed`, `encode_packed`) and `deobfuscate_bundle`.

### Local Invariants

- **Loopback-only & origin-scoped**: Server binds strictly to `127.0.0.1` and only reflects CORS headers for `ALLOWED_ORIGINS`. All endpoints except `/api/health` and `OPTIONS` enforce constant-time token equality. JSON bodies are capped at 8 MiB; raw/encoded frame uploads are capped at 256 MiB.
- **Filesystem traversal guards**: `_safe_asset_path()` and `validate_audio_path()` forbid escaping `<cache_dir>/unpacked/`; `_snapshot_path()` and `_snapshot_tables()` validate snapshot and part paths inside `local_server_dir`; `_public_version()` validates `dataVersion`/`assetVersion` against `^[0-9A-Za-z][0-9A-Za-z._-]*$`.
- **Non-destructive sync & snapshot pinning**: `/api/sync` clones `SourceManager` via `clone_for_sync()` under `state.lock` so failed downloads never disrupt active playback. `load_cached()` reopens the previously selected snapshot recorded in `voice-source.json` even if the local snapshot directory switched. `check_voice_updates()` caches public checks for 6 hours (`voice-check.json`), counts only newly added IDs with non-empty `voice`, and never mutates `self.master`.
- **PJSK AssetBundle & Cubism decoding rules**:
  - Bundles prefixed with `0x10000000` MUST have the 4-byte header stripped and the first 128 bytes XORed with `0xFF` where `(i % 8) < 5`.
  - `unity_rs.UnityRs.from_bytes(...)` MUST pass `unity_version="2022.3.62f2"`.
  - `AnimationClip` conversion MUST pass `CubismMotionTargets(parameters, parts)` parsed from the `.moc3` binary's section offset table at byte offset 64 (otherwise curve count drops to 0).
- **Post-3rd-anniversary `v2_` preference & anti-A-pose fallback**: `resolve_char_asset_name()` prefers primary (`not sub_/clb_`), `isNextGrade`/`v2_`, exact-unit assets and pairs `motionBundleName` with `motionBundleFallbacks` (`v2` <-> `v1`). `prepare_entry()` searches embedded clips, primary/fallback motion bundles, model bundle, and finally `unpack_fallback_idle_clip()` so characters never stall in raw `.moc3` A-pose.
- **Multi-tier bundle resolution**: `get_bundle_bytes()` checks (1) active & historical hash/crc/size-matching local snapshots (in `local` mode), (2) `<cache_dir>/bundles/<sha256>`, (3) optional shared directories configured via `ALLEGRO_VOICE_RESEKAI_DIRS`, and (4) official CDN using a CloudFront signed cookie (2.5h TTL, one automatic refresh retry on HTTP `403`).
- **Atomic video output & codec constraints**: `ExportManager` writes to `.<stem>.<job_id>.tmp<ext>` and replaces `output_path` only after FFmpeg exits `0` with non-zero bytes; deletes the temp file on failure/cancel/timeout. `encoded=True` (`-f h264`, `-c:v copy`) is valid strictly for `fmt == "mp4"` and even dimensions. `choose_h264()` actively probes `h264_nvenc`, `h264_qsv`, and `h264_amf` via a 2-frame `lavfi` test encode (6s timeout) and falls back to `libx264`.

## Subdirectories & System Boundaries

- [`./tests/README.md`](./tests/README.md) — Python `unittest` suite covering crypto, catalog, lip-sync, FFmpeg MP4/WebM-alpha export, update caching, security headers, and conditional snapshot checks.

## Global Invariants

- Runtime Python dependencies are pinned in `backend/requirements.txt` (`unity-rs`, `cridecoder`, `msgpack`, `cryptography`), plus `pyinstaller` in `backend/requirements-dev.txt` and `ffmpeg` on `PATH` (or configured via Settings / `ALLEGRO_VOICE_FFMPEG`).
- Packaged Windows builds (`app/electron-builder.yml`) bundle the frozen `--onedir` PyInstaller output (`backend/dist/allegro-voice-backend`) into `resources/backend/`.

## Global Side Effects

- Reads/writes cache state under `<cache_dir>`: `master/<dv>/*.json`, `manifest/<av>.bin`, `bundles/<sha256>`, `unpacked/{models,motions,voices,backgrounds}/`, `session.json`, `voice-source.json`, `voice-check.json`, and `snapshot-<sha256>.json`.
- Optionally reads user-configured local snapshot directories or shared bundle caches (`ALLEGRO_VOICE_RESEKAI_DIRS`) read-only.
- Issues outbound HTTPS requests to `MASTER_MIRRORS`, `game-version.sekai.colorfulpalette.org`, `issue.sekai.colorfulpalette.org`, and official CloudFront CDN hosts during public sync or on-demand asset downloads.
- Spawns `ffmpeg` subprocesses (and short `lavfi` encoder probes) and writes output videos and group dialogue `.txt`/`.json` sidecars to user-selected directories.

## System Verification

- Run from repository root (Windows): `py -3 -m unittest discover -s backend/tests -v`
- Run from repository root (POSIX): `python3 -m unittest discover -s backend/tests -v`
