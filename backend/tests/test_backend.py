"""Unit and integration tests for Allegro Voice Python backend."""
from __future__ import annotations

import hashlib
import io
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import wave
from http.server import ThreadingHTTPServer
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from catalog import (  # noqa: E402
    build_catalog,
    build_costumes_by_character,
    export_group_text,
    resolve_char_asset_name,
    resolve_default_model_bundle,
)
from exporter import ExportManager, find_ffmpeg  # noqa: E402
from pjsk_crypto import decode_packed, deobfuscate_bundle, encode_packed  # noqa: E402
from sekai_voice_backend import VoiceAppState, make_handler, main as backend_main  # noqa: E402
from sources import SourceManager  # noqa: E402
from unpacker import (  # noqa: E402
    compute_wav_lipsync,
    parse_moc3_ids,
    unpack_live2d_model,
    unpack_motion_clip,
    unpack_voice_cue,
)


def make_sine_wav(duration_sec: float = 0.5, freq: float = 440.0, amp: float = 0.4, sr: int = 16000) -> bytes:
    buf = io.BytesIO()
    nframes = int(duration_sec * sr)
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(nframes):
            val = int(max(-32767, min(32767, amp * 32767.0 * math.sin(2.0 * math.pi * freq * i / sr))))
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))
    return buf.getvalue()


class CryptoTests(unittest.TestCase):
    def test_packed_roundtrip(self):
        obj = {"version": "7.1.0", "items": [1, 2, 3], "ok": True}
        enc = encode_packed(obj)
        self.assertEqual(decode_packed(enc), obj)

    def test_deobfuscate_bundle(self):
        header = b"UnityFS\x00\x00\x00\x00\x08" + b"A" * 200
        obf = bytearray(header)
        for i in range(128):
            if (i % 8) < 5:
                obf[i] ^= 0xFF
        raw = b"\x10\x00\x00\x00" + bytes(obf)
        self.assertEqual(deobfuscate_bundle(raw), header)
        self.assertEqual(deobfuscate_bundle(header), header)


class CatalogTests(unittest.TestCase):
    def test_birthday_and_other_grouping(self):
        master = {
            "gameCharacters": [
                {"id": 1, "firstName": "星乃", "givenName": "一歌", "supportUnitType": "none"},
                {"id": 21, "firstName": "", "givenName": "初音ミク", "supportUnitType": "full"},
            ],
            "character2ds": [
                {"id": 101, "characterType": "game_character", "characterId": 1, "unit": "light_sound", "assetName": "01ichika"},
                {"id": 2101, "characterType": "game_character", "characterId": 21, "unit": "street", "assetName": "21miku"},
            ],
            "costume2ds": [
                {"id": 1, "character2dId": 101, "seq": 1, "name": "校服", "live2dAssetbundleName": "v2_01ichika_school01"},
                {"id": 2, "character2dId": 101, "seq": 2, "name": "常服", "live2dAssetbundleName": "v2_01ichika_casual"},
            ],
            "systemLive2ds": [
                {
                    "id": 10,
                    "characterId": 1,
                    "unit": "light_sound",
                    "serif": "一歌ちゃん、お誕生日おめでとう！",
                    "voice": "system_birthday_001_add2026_001",
                    "motion": "w-normal01-nod",
                    "expression": "face_smile_01",
                    "assetbundleName": "voicepack_birthday_001_2026",
                    "publishedAt": 1790000000000,
                    "closedAt": 1790086399000,
                    "specialSeasonId": 0,
                },
                {
                    "id": 11,
                    "characterId": 21,
                    "unit": "street",
                    "serif": "おめでとう！",
                    "voice": "partvoice_01_021_street",
                    "motion": "w-normal01-nod",
                    "expression": "face_smile_02",
                    "assetbundleName": "voicepack_21_street",
                    "publishedAt": 1790000000000,
                    "closedAt": 1790086399000,
                    "specialSeasonId": 0,
                },
                {
                    "id": 20,
                    "characterId": 1,
                    "unit": "light_sound",
                    "serif": "今日も練習がんばろう",
                    "voice": "system_home_001",
                    "motion": "w-normal01-nod",
                    "expression": "face_normal_01",
                    "assetbundleName": "voicepack_01",
                    "publishedAt": 1600000000000,
                    "closedAt": 4100000000000,
                    "specialSeasonId": 0,
                },
            ],
        }
        cat = build_catalog(master)
        self.assertEqual(len(cat["birthdayGroups"]), 1)
        bg = cat["birthdayGroups"][0]
        self.assertEqual(bg["key"], "birthday_2026_001")
        self.assertEqual(bg["title"], "一歌 2026 誕生日")
        self.assertEqual(len(bg["entries"]), 2)
        self.assertEqual(bg["entries"][1]["speakerLabel"], "初音ミク (Vivid BAD SQUAD)")
        self.assertEqual(bg["entries"][1]["modelBundleName"], "live2d/model/21miku_street")
        self.assertEqual(len(cat["otherGroups"]), 1)
        self.assertEqual(len(cat["costumesByChar"]["1"]), 2)

        with tempfile.TemporaryDirectory() as tmp:
            txt_p, json_p = export_group_text(bg, tmp)
            self.assertTrue(txt_p.is_file())
            self.assertTrue(json_p.is_file())
            self.assertIn("一歌ちゃん、お誕生日おめでとう！", txt_p.read_text(encoding="utf-8"))
            parsed = json.loads(json_p.read_text(encoding="utf-8"))
            self.assertEqual(parsed["count"], 2)

    def test_resolve_char_asset_name_prefers_v2_and_builds_motion_fallbacks(self):
        c2ds = [
            {"id": 1, "characterType": "game_character", "characterId": 1, "unit": "light_sound", "isNextGrade": False, "assetName": "01ichika"},
            {"id": 278, "characterType": "game_character", "characterId": 1, "unit": "light_sound", "isNextGrade": True, "assetName": "v2_01ichika"},
            {"id": 352, "characterType": "game_character", "characterId": 1, "unit": "light_sound", "isNextGrade": True, "assetName": "v2_sub_child10_ichika"},
        ]
        self.assertEqual(resolve_char_asset_name(c2ds, 1, "light_sound"), "v2_01ichika")
        # Compatibility when isNextGrade is omitted in synthetic tests
        legacy_c2ds = [
            {"id": 1, "characterType": "game_character", "characterId": 1, "unit": "light_sound", "assetName": "01ichika"},
        ]
        self.assertEqual(resolve_char_asset_name(legacy_c2ds, 1, "light_sound"), "01ichika")

        master = {
            "gameCharacters": [{"id": 1, "firstName": "星乃", "givenName": "一歌", "supportUnitType": "none"}],
            "character2ds": c2ds,
            "costume2ds": [],
            "systemLive2ds": [
                {
                    "id": 7441,
                    "characterId": 1,
                    "unit": "light_sound",
                    "serif": "テスト",
                    "voice": "system_birthday_008_add2026_001",
                    "motion": "w-normal03-tilthead",
                    "expression": "face_smile_02",
                    "assetbundleName": "voicepack_birth_08_2026",
                    "publishedAt": 1796482800000,
                    "closedAt": 1796569199000,
                    "specialSeasonId": 0,
                }
            ],
        }
        cat = build_catalog(master)
        entry = cat["birthdayGroups"][0]["entries"][0]
        self.assertEqual(entry["motionBundleName"], "live2d/motion/v2_01ichika_motion_base")
        self.assertEqual(entry["motionBundleFallbacks"], ["live2d/motion/01ichika_motion_base"])

    def test_resolve_default_model_bundle_virtual_singer_units(self):
        existing = {
            "live2d/model/v2_21miku_normal",
            "live2d/model/v2_21miku_idol",
            "live2d/model/v2_21miku_band",
            "live2d/model/v2_21miku_street",
            "live2d/model/v2_21miku_wonder",
            "live2d/model/v2_21miku_night",
            "live2d/model/22rin_idol",
            "live2d/model/v2_22rin_normal",
            "live2d/model/v2_01ichika_school01",
            "live2d/model/v2_08shizuku_casual",
        }
        exists = existing.__contains__
        self.assertEqual(resolve_default_model_bundle(21, "idol", "v2_21miku", exists), "live2d/model/v2_21miku_idol")
        self.assertEqual(resolve_default_model_bundle(21, "light_sound", "v2_21miku", exists), "live2d/model/v2_21miku_band")
        self.assertEqual(resolve_default_model_bundle(21, "street", "v2_21miku", exists), "live2d/model/v2_21miku_street")
        self.assertEqual(resolve_default_model_bundle(21, "theme_park", "v2_21miku", exists), "live2d/model/v2_21miku_wonder")
        self.assertEqual(resolve_default_model_bundle(21, "school_refusal", "v2_21miku", exists), "live2d/model/v2_21miku_night")
        self.assertEqual(resolve_default_model_bundle(21, "piapro", "v2_21miku", exists), "live2d/model/v2_21miku_normal")
        # Fallback to v1 unit model before v2 normal when v2 unit model does not exist
        self.assertEqual(resolve_default_model_bundle(22, "idol", "v2_22rin", exists), "live2d/model/22rin_idol")
        # Fallback to normal when neither v2 nor v1 unit model exists
        self.assertEqual(resolve_default_model_bundle(22, "street", "v2_22rin", exists), "live2d/model/v2_22rin_normal")
        # Regular characters keep school01 -> casual priority
        self.assertEqual(resolve_default_model_bundle(1, "light_sound", "v2_01ichika", exists), "live2d/model/v2_01ichika_school01")
        self.assertEqual(resolve_default_model_bundle(8, "idol", "v2_08shizuku", exists), "live2d/model/v2_08shizuku_casual")

    def test_costumes_by_character_prefers_v2(self):
        c2ds = [
            {"id": 21, "characterType": "game_character", "characterId": 21, "unit": "piapro", "isNextGrade": False, "assetName": "21miku"},
            {"id": 25, "characterType": "game_character", "characterId": 21, "unit": "idol", "isNextGrade": False, "assetName": "21miku"},
            {"id": 429, "characterType": "game_character", "characterId": 21, "unit": "idol", "isNextGrade": True, "assetName": "v2_21miku"},
        ]
        costumes = [
            {"id": 87, "character2dId": 25, "seq": None, "name": "偶像", "live2dAssetbundleName": "21miku_idol"},
            {"id": 429, "character2dId": 429, "seq": None, "name": "偶像 v2", "live2dAssetbundleName": "v2_21miku_idol"},
            {"id": 218, "character2dId": 21, "seq": None, "name": "联动", "live2dAssetbundleName": "clb01_21miku"},
        ]
        by_char = build_costumes_by_character(costumes, c2ds)
        bundles = [c["bundleName"] for c in by_char[21]]
        self.assertEqual(
            bundles,
            ["live2d/model/v2_21miku_idol", "live2d/model/21miku_idol", "live2d/model/clb01_21miku"],
        )


class UnpackerAndExporterTests(unittest.TestCase):
    def test_wav_lipsync(self):
        wav = make_sine_wav(duration_sec=0.5, amp=0.5)
        lip = compute_wav_lipsync(wav, fps=60)
        self.assertAlmostEqual(lip["durationSec"], 0.5, places=2)
        self.assertEqual(len(lip["rms"]), 30)
        self.assertGreater(max(lip["rms"]), 0.4)

    def test_ffmpeg_mp4_and_webm_alpha_export(self):
        ffmpeg = find_ffmpeg()
        ffprobe = str(Path(ffmpeg).with_name("ffprobe.exe" if sys.platform == "win32" else "ffprobe"))
        wav = make_sine_wav(duration_sec=0.25, amp=0.35)
        w, h, fps, frames = 160, 90, 30, 15
        # Solid semi-transparent cyan pixel (RGBA)
        frame = bytes([0, 200, 255, 180]) * (w * h)

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            wav_path = tmp_dir / "voice.wav"
            wav_path.write_bytes(wav)
            mgr = ExportManager()

            # 1. MP4
            mp4_out = tmp_dir / "out.mp4"
            job = mgr.start(w, h, fps, "mp4", wav_path, mp4_out, 0.5, vflip=True)
            mgr.write_frames(job["jobId"], frame * frames)
            res = mgr.finish(job["jobId"])
            self.assertTrue(res["ok"])
            self.assertTrue(mp4_out.is_file())

            # 2. WebM Alpha
            webm_out = tmp_dir / "out.webm"
            job2 = mgr.start(w, h, fps, "webm_alpha", wav_path, webm_out, 0.5, vflip=True)
            mgr.write_frames(job2["jobId"], frame * frames)
            res2 = mgr.finish(job2["jobId"])
            self.assertTrue(res2["ok"])
            self.assertTrue(webm_out.is_file())

            if Path(ffprobe).is_file() or shutil.which("ffprobe"):
                probe = subprocess.check_output(
                    [ffprobe, "-v", "error", "-show_streams", "-of", "json", str(webm_out)],
                    text=True,
                )
                streams = json.loads(probe)["streams"]
                v_streams = [s for s in streams if s.get("codec_type") == "video"]
                a_streams = [s for s in streams if s.get("codec_type") == "audio"]
                self.assertEqual(len(v_streams), 1)
                tags = {str(k).lower(): str(v) for k, v in (v_streams[0].get("tags") or {}).items()}
                self.assertEqual(tags.get("alpha_mode"), "1")
                self.assertEqual(len(a_streams), 1)
                # Verify VP9 alpha actually decodes non-255 alpha (~180)
                decoded_rgba = subprocess.check_output(
                    [ffmpeg, "-v", "error", "-c:v", "libvpx-vp9", "-i", str(webm_out), "-vframes", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"]
                )
                self.assertEqual(len(decoded_rgba), w * h * 4)
                alpha_sample = decoded_rgba[3]
                self.assertTrue(160 <= alpha_sample <= 200, f"Expected preserved alpha ~180, got {alpha_sample}")

    def test_real_snapshot_live2d_motion_and_voice_if_present(self):
        raw_local = os.environ.get("ALLEGRO_VOICE_TEST_LOCAL_SERVER_DIR", "").strip()
        local_priv = Path(raw_local) if raw_local else None
        if not local_priv or not (local_priv / "active-snapshot.json").is_file():
            self.skipTest("ALLEGRO_VOICE_TEST_LOCAL_SERVER_DIR not set or no active snapshot present")

        with tempfile.TemporaryDirectory() as tmp:
            sm = SourceManager(tmp, local_server_dir=local_priv)
            st = sm.sync_local_server()
            self.assertTrue(st["ready"])
            cat = build_catalog(sm.master, bundle_exists=sm.bundle_exists)
            self.assertGreater(len(cat["birthdayGroups"]) + len(cat["otherGroups"]), 0)

            # Pick an entry whose model, motion, and voice bundles are cached locally
            snap_dir = sm.local_snapshot_dir
            reusable = sm.local_reusable
            def is_cached(bname: str) -> bool:
                k = hashlib.sha256(bname.encode()).hexdigest()
                return (snap_dir / "assets" / k).is_file() or (bname in reusable)

            picked = None
            for g in cat["birthdayGroups"] + cat["otherGroups"]:
                for e in g["entries"]:
                    if is_cached(e["modelBundleName"]) and is_cached(e["voiceBundleName"]):
                        picked = e
                        break
                if picked:
                    break
            if not picked:
                self.skipTest("No simultaneously cached model+voice entry in local snapshot")

            m_dir = Path(tmp) / "unpacked_model"
            m_info = unpack_live2d_model(sm.get_bundle_bytes(picked["modelBundleName"]), picked["modelBundleName"], m_dir)
            self.assertTrue((m_dir / "model.model3.json").is_file())
            self.assertGreater(len(m_info["targets"]["parameters"]), 20)
            self.assertGreater(len(m_info["targets"]["parts"]), 5)

            v_res = unpack_voice_cue(
                sm.get_bundle_bytes(picked["voiceBundleName"]),
                picked["voiceBundleName"],
                picked["voice"],
                Path(tmp) / "voice.wav",
                Path(tmp) / "voice.lipsync.json",
            )
            self.assertGreater(v_res["lipSync"]["durationSec"], 0.1)
            self.assertGreater(max(v_res["lipSync"]["rms"]), 0.05)

            if is_cached(picked["motionBundleName"]) and picked["motion"]:
                mo_out = unpack_motion_clip(
                    sm.get_bundle_bytes(picked["motionBundleName"]),
                    picked["motionBundleName"],
                    picked["motion"],
                    m_info["targets"],
                    Path(tmp) / "motion.motion3.json",
                )
                if mo_out:
                    mjson = json.loads(mo_out.read_text(encoding="utf-8"))
                    self.assertGreater(mjson["Meta"]["CurveCount"], 0)

    def test_ichika_v2_and_v1_prepare_entry_if_cached(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = VoiceAppState(Path(tmp), local_server_dir=None, token="testtok")
            if 7441 not in state.entries_by_id or state.sources._find_in_resekai("live2d/model/v2_01ichika_school01") is None:
                self.skipTest("Offline shared entry 7441 assets not present")

            res_v2 = state.prepare_entry(7441)
            self.assertEqual(res_v2["modelBundle"], "live2d/model/v2_01ichika_school01")
            self.assertIsNotNone(res_v2["motionUrl"])
            self.assertIsNotNone(res_v2["expressionUrl"])
            v2_rel = res_v2["motionUrl"].split("/api/assets/", 1)[1].split("?", 1)[0]
            v2_motion = json.loads((state.unpacked_dir / v2_rel).read_text(encoding="utf-8"))
            self.assertGreater(v2_motion["Meta"]["CurveCount"], 0)
            v2_ids = {c["Id"] for c in v2_motion["Curves"]}
            self.assertIn("ParamArmL1", v2_ids)
            self.assertIn("ParamArmR1", v2_ids)

    def test_exporter_validates_even_dimensions_and_cancels_all(self):
        mgr = ExportManager()
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "voice.wav"
            wav_path.write_bytes(make_sine_wav())
            with self.assertRaises(ValueError):
                mgr.start(101, 100, 30, "mp4", wav_path, Path(tmp) / "bad.mp4", 0.5)
            job = mgr.start(160, 90, 30, "mp4", wav_path, Path(tmp) / "ok.mp4", 0.5)
            self.assertIn(job["jobId"], mgr._jobs)
            mgr.cancel_all()
            self.assertEqual(mgr._jobs, {})

    def test_backend_self_test_and_security_headers(self):
        self.assertEqual(backend_main(["--self-test"]), 0)
        with tempfile.TemporaryDirectory() as tmp:
            state = VoiceAppState(Path(tmp), local_server_dir=Path(tmp) / "priv", token="secret123")
            server_ref: list[ThreadingHTTPServer] = []
            server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state, server_ref))
            server_ref.append(server)
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            try:
                req_evil = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/health",
                    headers={"Origin": "https://evil.example"},
                )
                with urllib.request.urlopen(req_evil, timeout=5) as resp:
                    self.assertIsNone(resp.headers.get("Access-Control-Allow-Origin"))
                    health = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(health["ok"])
                    self.assertNotIn("localServerDir", health)
                    self.assertNotIn("status", health)

                req_local = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/status",
                    headers={"Origin": "app://local", "X-AllegroVoice-Token": "secret123"},
                )
                with urllib.request.urlopen(req_local, timeout=5) as resp:
                    self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "app://local")
                    st = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(st["ok"])
                    self.assertIn("ffmpegAvailable", st["status"])

                req_cat = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/catalog",
                    headers={"Origin": "app://local", "X-AllegroVoice-Token": "secret123"},
                )
                with urllib.request.urlopen(req_cat, timeout=5) as resp:
                    cat = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(cat["ok"])
                    self.assertEqual(cat["birthdayGroups"], [])
                    self.assertEqual(cat["otherGroups"], [])
                    self.assertEqual(cat["costumesByChar"], {})
            finally:
                server.shutdown()
                server.server_close()


class GroupPrefetchTests(unittest.TestCase):
    def _seed_master_state(self, root: Path) -> VoiceAppState:
        state = VoiceAppState(root, local_server_dir=None, token="secret123")
        state.sources.master = {
            "gameCharacters": [
                {"id": 1, "firstName": "星乃", "givenName": "一歌", "supportUnitType": "none"},
                {"id": 21, "firstName": "", "givenName": "初音ミク", "supportUnitType": "full"},
            ],
            "character2ds": [
                {"id": 278, "characterType": "game_character", "characterId": 1, "unit": "light_sound", "isNextGrade": True, "assetName": "v2_01ichika"},
                {"id": 479, "characterType": "game_character", "characterId": 21, "unit": "idol", "isNextGrade": True, "assetName": "v2_21miku"},
            ],
            "costume2ds": [],
            "systemLive2ds": [
                {
                    "id": 7441,
                    "characterId": 1,
                    "unit": "light_sound",
                    "serif": "テスト1",
                    "voice": "system_birthday_008_add2026_001",
                    "motion": "w-normal03-tilthead",
                    "expression": "face_smile_02",
                    "assetbundleName": "voicepack_birth_08_2026",
                    "publishedAt": 1796482800000,
                    "closedAt": 1796569199000,
                    "specialSeasonId": 0,
                },
                {
                    "id": 7460,
                    "characterId": 21,
                    "unit": "idol",
                    "serif": "テスト2",
                    "voice": "partvoice_20_021_idol",
                    "motion": "w-normal04-tilthead",
                    "expression": "face_idol_smile_03",
                    "assetbundleName": "voicepack_21_idol",
                    "publishedAt": 1796482800000,
                    "closedAt": 1796569199000,
                    "specialSeasonId": 0,
                },
            ],
        }
        state.rebuild_catalog()
        return state

    def _populate_unpacked(self, state: VoiceAppState, entry: dict, *, with_ready: bool = True) -> None:
        paths = state.entry_paths(entry)
        m_dir = paths["m_dir"]
        m_dir.mkdir(parents=True, exist_ok=True)
        (m_dir / "model.model3.json").write_text("{}", encoding="utf-8")
        (m_dir / "targets.json").write_text(json.dumps({"parameters": ["ParamAngleX"], "parts": ["PartBody"]}), encoding="utf-8")
        mo_hash = hashlib.sha1(f"{paths['motion_bundle']}|{paths['m_hash']}".encode()).hexdigest()[:12]
        mo_dir = state.unpacked_dir / "motions" / mo_hash
        mo_dir.mkdir(parents=True, exist_ok=True)
        if entry.get("motion"):
            (mo_dir / f"body_{entry['motion'].lower()}.motion3.json").write_text('{"Meta":{"CurveCount":1},"Curves":[]}', encoding="utf-8")
        if entry.get("expression"):
            (mo_dir / f"face_{entry['expression'].lower()}.motion3.json").write_text('{"Meta":{"CurveCount":1},"Curves":[]}', encoding="utf-8")
        paths["wav_path"].parent.mkdir(parents=True, exist_ok=True)
        paths["wav_path"].write_bytes(make_sine_wav())
        paths["lip_path"].write_text(json.dumps({"fps": 60, "durationSec": 0.5, "rms": [0.2]}), encoding="utf-8")
        if with_ready:
            paths["ready_path"].parent.mkdir(parents=True, exist_ok=True)
            paths["ready_path"].write_bytes(b"1")

    def test_prepare_entry_fast_path_skips_bundle_fetch_and_group_endpoints(self):
        import time
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp:
            state = self._seed_master_state(Path(tmp))
            e1 = state.entries_by_id[7441]
            e2 = state.entries_by_id[7460]
            self.assertEqual(e2["modelBundleName"], "live2d/model/v2_21miku_idol")
            self._populate_unpacked(state, e1, with_ready=True)

            # Fast-path prepare_entry for fully unpacked entry + pre-unpacked bg avoids any get_bundle_bytes call
            bg_hash = hashlib.sha1(b"area/common_bg").hexdigest()[:10]
            bg_file = state.unpacked_dir / "backgrounds" / f"common_bg_{bg_hash}.png"
            bg_file.parent.mkdir(parents=True, exist_ok=True)
            bg_file.write_bytes(b"PNG" + b"\x00" * 128)
            with patch.object(state.sources, "get_bundle_bytes", side_effect=AssertionError("should not fetch")) as mock_get:
                res = state.prepare_entry(7441)
                self.assertEqual(mock_get.call_count, 0)
                self.assertIn("/api/assets/", res["modelUrl"])
                self.assertIsNotNone(res["bgUrl"])

            server_ref: list[ThreadingHTTPServer] = []
            server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state, server_ref))
            server_ref.append(server)
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            headers = {"X-AllegroVoice-Token": "secret123", "Content-Type": "application/json"}
            try:
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/group-cache-status?groupKey=birthday_2026_008",
                    headers={"X-AllegroVoice-Token": "secret123"},
                )
                with urllib.request.urlopen(req, timeout=5) as resp:
                    status_before = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(status_before["total"], 2)
                self.assertEqual(status_before["cachedCount"], 1)
                self.assertEqual(status_before["cachedEntryIds"], [7441])

                def fake_prepare(eid: int, costume_bundle=None, bg_bundle=None):
                    self._populate_unpacked(state, state.entries_by_id[eid], with_ready=True)
                    return {"entry": state.entries_by_id[eid]}

                with patch.object(state.sources, "get_bundle_bytes", return_value=b"bundle"), \
                     patch("sekai_voice_backend.unpack_live2d_model", side_effect=lambda *_a, **_kw: {"targets": {"parameters": [], "parts": []}}), \
                     patch("sekai_voice_backend.unpack_voice_cues_batch", return_value={}), \
                     patch("sekai_voice_backend.unpack_motion_clips_batch", return_value=set()), \
                     patch.object(state, "prepare_entry", side_effect=fake_prepare):
                    start_req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/api/prepare-group/start",
                        data=json.dumps({"groupKey": "birthday_2026_008"}).encode("utf-8"),
                        method="POST",
                        headers=headers,
                    )
                    with urllib.request.urlopen(start_req, timeout=5) as resp:
                        job = json.loads(resp.read().decode("utf-8"))
                    job_id = job["jobId"]

                    deadline = time.time() + 5.0
                    while job["status"] == "running" and time.time() < deadline:
                        time.sleep(0.05)
                        poll_req = urllib.request.Request(
                            f"http://127.0.0.1:{port}/api/prepare-group/status?jobId={job_id}",
                            headers={"X-AllegroVoice-Token": "secret123"},
                        )
                        with urllib.request.urlopen(poll_req, timeout=5) as resp:
                            job = json.loads(resp.read().decode("utf-8"))

                self.assertEqual(job["status"], "done")
                self.assertEqual(job["completed"], 2)
                self.assertEqual(set(job["cachedEntryIds"]), {7441, 7460})

                cancel_req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/prepare-group/cancel",
                    data=json.dumps({"jobId": job_id}).encode("utf-8"),
                    method="POST",
                    headers=headers,
                )
                with urllib.request.urlopen(cancel_req, timeout=5) as resp:
                    self.assertTrue(json.loads(resp.read().decode("utf-8"))["ok"])
            finally:
                state.cancel_prepare_group(wait=True)
                server.shutdown()
                server.server_close()

    def test_prepare_entry_cache_first_clip_fallback_and_ready_persistence(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state = self._seed_master_state(root)
            e1 = state.entries_by_id[7441]
            paths = state.entry_paths(e1)
            m_dir = paths["m_dir"]
            m_dir.mkdir(parents=True, exist_ok=True)
            (m_dir / "model.model3.json").write_text("{}", encoding="utf-8")
            (m_dir / "targets.json").write_text(json.dumps({"parameters": ["ParamAngleX"], "parts": ["PartBody"]}), encoding="utf-8")
            paths["wav_path"].parent.mkdir(parents=True, exist_ok=True)
            paths["wav_path"].write_bytes(make_sine_wav())
            paths["lip_path"].write_text(json.dumps({"fps": 60, "durationSec": 0.5, "rms": [0.2]}), encoding="utf-8")
            bg_hash = hashlib.sha1(b"area/common_bg").hexdigest()[:10]
            bg_file = state.unpacked_dir / "backgrounds" / f"common_bg_{bg_hash}.png"
            bg_file.parent.mkdir(parents=True, exist_ok=True)
            bg_file.write_bytes(b"PNG" + b"\x00" * 128)

            # Place clips ONLY under the fallback motion bundle (2nd candidate), with no .ready file.
            fallback_bundle = "live2d/motion/01ichika_motion_base"
            self.assertIn(fallback_bundle, e1["motionBundleFallbacks"])
            fb_mo_hash = hashlib.sha1(f"{fallback_bundle}|{paths['m_hash']}".encode()).hexdigest()[:12]
            fb_mo_dir = state.unpacked_dir / "motions" / fb_mo_hash
            fb_mo_dir.mkdir(parents=True, exist_ok=True)
            (fb_mo_dir / f"body_{e1['motion'].lower()}.motion3.json").write_text('{"Meta":{"CurveCount":1},"Curves":[]}', encoding="utf-8")
            (fb_mo_dir / f"face_{e1['expression'].lower()}.motion3.json").write_text('{"Meta":{"CurveCount":1},"Curves":[]}', encoding="utf-8")

            with patch.object(state.sources, "get_bundle_bytes", side_effect=AssertionError("should not fetch")), \
                 patch("sekai_voice_backend.unpack_motion_clip", side_effect=AssertionError("should not unpack")):
                res = state.prepare_entry(7441)
                self.assertIn(f"motions/{fb_mo_hash}/body_{e1['motion'].lower()}.motion3.json", res["motionUrl"])
                self.assertIn(f"motions/{fb_mo_hash}/face_{e1['expression'].lower()}.motion3.json", res["expressionUrl"])

        # Case 2: missing clips fall back to idle on 2nd candidate, persist in .ready across restarts, and invalidate cleanly.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state = self._seed_master_state(root)
            e1 = state.entries_by_id[7441]
            paths = state.entry_paths(e1)
            m_dir = paths["m_dir"]
            m_dir.mkdir(parents=True, exist_ok=True)
            (m_dir / "model.model3.json").write_text("{}", encoding="utf-8")
            (m_dir / "targets.json").write_text(json.dumps({"parameters": ["ParamAngleX"], "parts": ["PartBody"]}), encoding="utf-8")
            paths["wav_path"].parent.mkdir(parents=True, exist_ok=True)
            paths["wav_path"].write_bytes(make_sine_wav())
            paths["lip_path"].write_text(json.dumps({"fps": 60, "durationSec": 0.5, "rms": [0.2]}), encoding="utf-8")
            bg_hash = hashlib.sha1(b"area/common_bg").hexdigest()[:10]
            bg_file = state.unpacked_dir / "backgrounds" / f"common_bg_{bg_hash}.png"
            bg_file.parent.mkdir(parents=True, exist_ok=True)
            bg_file.write_bytes(b"PNG" + b"\x00" * 128)

            fallback_bundle = "live2d/motion/01ichika_motion_base"
            fb_mo_hash = hashlib.sha1(f"{fallback_bundle}|{paths['m_hash']}".encode()).hexdigest()[:12]
            idle_file = state.unpacked_dir / "motions" / fb_mo_hash / "body__fallback_idle.motion3.json"

            def fake_fallback(_raw, bname, _targets, out_path: Path):
                if bname != fallback_bundle:
                    return None
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_text('{"Meta":{"CurveCount":1},"Curves":[]}', encoding="utf-8")
                return out_path

            with patch.object(state.sources, "get_bundle_bytes", return_value=b"bundle") as mock_get, \
                 patch("sekai_voice_backend.unpack_motion_clip", return_value=None) as mock_clip, \
                 patch("sekai_voice_backend.unpack_fallback_idle_clip", side_effect=fake_fallback) as mock_fb:
                res1 = state.prepare_entry(7441)
                self.assertGreater(mock_get.call_count, 0)
                self.assertGreater(mock_clip.call_count, 0)
                self.assertEqual(mock_fb.call_count, 2)

            self.assertIn(f"motions/{fb_mo_hash}/body__fallback_idle.motion3.json", res1["motionUrl"])
            self.assertIsNone(res1["expressionUrl"])
            ready_meta = json.loads(paths["ready_path"].read_text(encoding="utf-8"))
            self.assertEqual(ready_meta["v"], 1)
            self.assertIsNone(ready_meta["exprRel"])
            self.assertEqual(ready_meta["motionRel"], f"motions/{fb_mo_hash}/body__fallback_idle.motion3.json")

            # In-memory cache hit
            with patch.object(state.sources, "get_bundle_bytes", side_effect=AssertionError("should not fetch")), \
                 patch("sekai_voice_backend.unpack_motion_clip", side_effect=AssertionError("should not unpack clip")), \
                 patch("sekai_voice_backend.unpack_fallback_idle_clip", side_effect=AssertionError("should not unpack idle")):
                res2 = state.prepare_entry(7441)
            self.assertEqual(res2["motionUrl"], res1["motionUrl"])
            self.assertIsNone(res2["expressionUrl"])

            # Fresh VoiceAppState (cold memory, warm .ready JSON)
            state2 = self._seed_master_state(root)
            with patch.object(state2.sources, "get_bundle_bytes", side_effect=AssertionError("should not fetch")), \
                 patch("sekai_voice_backend.unpack_motion_clip", side_effect=AssertionError("should not unpack clip")), \
                 patch("sekai_voice_backend.unpack_fallback_idle_clip", side_effect=AssertionError("should not unpack idle")):
                res3 = state2.prepare_entry(7441)
            self.assertEqual(res3["motionUrl"], res1["motionUrl"])
            self.assertIsNone(res3["expressionUrl"])

            # Deleting cached fallback motion invalidates cache
            idle_file.unlink()
            with patch.object(state2.sources, "get_bundle_bytes", side_effect=RuntimeError("cache invalidated")) as mock_get2, \
                 patch("sekai_voice_backend.unpack_motion_clip", return_value=None):
                with self.assertRaises(RuntimeError):
                    state2.prepare_entry(7441)
                self.assertGreater(mock_get2.call_count, 0)

            # rebuild_catalog clears in-memory cache
            self.assertGreater(len(state._prepared_cache), 0)
            state.rebuild_catalog()
            self.assertEqual(state._prepared_cache, {})


if __name__ == "__main__":
    unittest.main()
