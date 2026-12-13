# Backend Test Suite (`backend/tests`)

## Overview

Python `unittest` suite verifying the local backend's cryptographic primitives, PJSK bundle deobfuscation, voice catalog grouping and sidecar export, `v2_` character asset resolution and motion fallbacks, WAV RMS lip-sync analysis, FFmpeg MP4 and transparent WebM VP9 encoding, public/local voice-update detection and snapshot pinning across restarts, and hardware-encoder fallback to software `libx264`.

## Interface

### `test_backend.py`

- Helper: `make_sine_wav(duration_sec=0.5, freq=440.0, amp=0.4, sr=16000) -> bytes`
- `CryptoTests`:
  - `test_packed_roundtrip` — `encode_packed` / `decode_packed` AES-CBC + MessagePack symmetry.
  - `test_deobfuscate_bundle` — `0x10000000` header stripping + first-128-byte `(i % 8) < 5` XOR and passthrough on plain `UnityFS`.
- `CatalogTests`:
  - `test_birthday_and_other_grouping` — `build_catalog` birthday vs. home grouping, Virtual Singer unit speaker labels, costume indexing, and `export_group_text` TXT/JSON generation.
  - `test_resolve_char_asset_name_prefers_v2_and_builds_motion_fallbacks` — `v2_` primary asset ranking over legacy and `v2_sub_*` variants, plus `motionBundleFallbacks`.
- `UnpackerAndExporterTests`:
  - `test_wav_lipsync` — 60fps RMS envelope duration, frame count, and amplitude check.
  - `test_ffmpeg_mp4_and_webm_alpha_export` — end-to-end `ExportManager` MP4 and `webm_alpha` export; verifies `alpha_mode=1` stream metadata via `ffprobe` and decodes frame 0 RGBA to assert preserved alpha (`160 <= alpha <= 200` for input `180`).
  - `test_real_snapshot_live2d_motion_and_voice_if_present` — conditional integration test gated by `ALLEGRO_VOICE_TEST_LOCAL_SERVER_DIR` (`unpack_live2d_model`, `unpack_voice_cue`, `unpack_motion_clip` `CurveCount > 0`).
  - `test_ichika_v2_and_v1_prepare_entry_if_cached` — conditional offline `VoiceAppState.prepare_entry(7441)` test when optional shared caches (`ALLEGRO_VOICE_RESEKAI_DIRS`) are configured.
  - `test_exporter_validates_even_dimensions_and_cancels_all` — validates MP4 even-dimension enforcement and `ExportManager.cancel_all()`.
  - `test_backend_self_test_and_security_headers` — verifies `--self-test`, origin-restricted CORS, redacted `/api/health`, and `ffmpegAvailable` in `/api/status`.

### `test_voice_updates.py`

- `VoiceUpdateTests`:
  - `test_check_only_voice_additions_and_cache` — mocked public `check_voice_updates` counting only newly added IDs with non-empty `voice`, enforcing 6-hour cache unless `force=True`, and keeping `self.master` untouched.
  - `test_check_voice_updates_before_master_loaded` — verifies `check_voice_updates` succeeds before masterdata is loaded.
  - `test_restart_keeps_selected_snapshot_until_sync` — verifies `load_cached()` restores the previously selected local snapshot after the server switches snapshots (even if old raw part files were pruned), reports pending updates, and only advances after `sync_local_server()`.
  - `test_snapshot_rejects_path_traversal` — verifies `_snapshot_tables()` rejects `../` part paths.
  - `test_unavailable_devices_use_software` — mocks failed hardware probe commands (`returncode=1`) and verifies `choose_h264` probes all 3 hardware encoders before falling back to `libx264`.

## Invariants

- **Temp-directory isolation**: Every test writes exclusively to `tempfile.TemporaryDirectory()` cleaned up on teardown; `VoiceUpdateTests` patches `sources.RESEKAI_SHARED_DIRS` to `[]` to stay independent of host caches.
- **Zero live network calls**: All HTTP interactions in `test_voice_updates.py` are mocked with `unittest.mock.patch`; tests MUST pass offline.
- **Graceful skipping for host-optional assets**: Real-asset integration tests call `self.skipTest(...)` when optional env-configured local snapshot or shared cache fixtures are absent.
- **Packaging exclusion**: PyInstaller freezes `sekai_voice_backend.py` without bundling `backend/tests/**`.

## Side Effects

- Spawns `ffmpeg` (and `ffprobe` when available) to encode and decode small synthetic `160x90` test clips inside temporary directories.
- Optionally reads env-configured local snapshot/cache directories (`ALLEGRO_VOICE_TEST_LOCAL_SERVER_DIR`, `ALLEGRO_VOICE_RESEKAI_DIRS`) read-only when set.

## Verification

- Run from repository root (Windows): `py -3 -m unittest discover -s backend/tests -v`
- Run from repository root (POSIX): `python3 -m unittest discover -s backend/tests -v`
