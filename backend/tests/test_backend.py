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

from catalog import build_catalog, export_group_text, resolve_char_asset_name  # noqa: E402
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
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
