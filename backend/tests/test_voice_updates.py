import gzip
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from exporter import choose_h264
from pjsk_crypto import encode_packed
import sources
from sources import SourceManager


class VoiceUpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.server = self.root / 'server'
        indexes = patch('sources.RESEKAI_SHARED_DIRS', [])
        indexes.start()
        self.addCleanup(indexes.stop)
        self.sm = SourceManager(self.root, self.server)
        self.rows = [{'id': 1, 'voice': 'one'}]

    @patch('sources._http_get')
    def test_check_voice_updates_before_master_loaded(self, get):
        info = {'dataVersion': '2', 'assetVersion': '2', 'appVersion': '1'}
        get.side_effect = [json.dumps(info).encode(), json.dumps(self.rows).encode()]
        self.assertEqual(self.sm.check_voice_updates(), 1)

    def test_snapshot_rejects_path_traversal(self):
        d = self.server / 'snapshots' / 'bad'
        d.mkdir(parents=True)
        (d / 'manifest.json').write_text(json.dumps({'version': {'dataVersion': 'bad'},
                                                     'parts': [{'name': '../escape'}]}))
        with self.assertRaises(ValueError):
            self.sm._snapshot_tables(d)

    @patch('sources._http_get')
    def test_check_only_voice_additions_and_cache(self, get):
        self.sm.master = {'systemLive2ds': self.rows}
        self.sm.version_info = {'dataVersion': '1'}
        info = {'dataVersion': '2', 'assetVersion': '2', 'appVersion': '1'}
        get.side_effect = [json.dumps(info).encode(), json.dumps(self.rows + [
            {'id': 2, 'voice': ''}, {'id': 3, 'voice': 'new'}]).encode()]
        self.assertEqual(self.sm.check_voice_updates(), 1)
        self.assertEqual(self.sm.check_voice_updates(), 1)
        self.assertEqual(get.call_count, 2)
        self.assertTrue(get.call_args.args[0].endswith('/systemLive2ds.json'))
        self.assertEqual(self.sm.master['systemLive2ds'], self.rows)
        get.side_effect = [json.dumps(info).encode(), json.dumps(self.rows).encode()]
        self.assertEqual(self.sm.check_voice_updates(force=True), 0)
        self.assertEqual(get.call_count, 4)

    def snapshot(self, name, rows):
        d = self.server / 'snapshots' / name
        d.mkdir(parents=True)
        (d / 'manifest.json').write_text(json.dumps({'version': {'dataVersion': name},
                                                     'parts': [{'name': 'part'}]}))
        (d / 'part').write_bytes(encode_packed({'systemLive2ds': rows}))
        (d / 'asset-index.bin').write_bytes(encode_packed({'bundles': {}}))
        (self.server / 'active-snapshot.json').write_text(json.dumps({'id': name}))

    def test_restart_keeps_selected_snapshot_until_sync(self):
        self.snapshot('old', self.rows)
        self.sm.sync_local_server()
        self.snapshot('new', self.rows + [{'id': 99, 'voice': 'new'}])
        (self.server / 'snapshots' / 'old' / 'part').unlink()
        restarted = SourceManager(self.root, self.server)
        self.assertTrue(restarted.load_cached())
        self.assertEqual(restarted.mode, 'local')
        self.assertEqual(restarted.check_voice_updates(), 1)
        self.assertEqual(restarted.master['systemLive2ds'], self.rows)
        restarted.sync_local_server()
        self.assertEqual(restarted.check_voice_updates(), 0)
        self.assertEqual(len(restarted.master['systemLive2ds']), 2)

    @patch('exporter.subprocess.run')
    def test_unavailable_devices_use_software(self, run):
        run.return_value.returncode = 1
        self.assertEqual(choose_h264('mock-device', 1024, 1600, 60), 'libx264')
        self.assertEqual(run.call_count, 3)

    @patch('sources._http_post_cookie', return_value='CloudFront-Policy=ok')
    @patch('sources._http_get')
    def test_local_snapshot_auto_fetches_app_hash_and_preserves_public_session(self, get, post_cookie):
        self.snapshot('snap1', self.rows)
        # Seed cached public master, manifest, and session
        pub_mdir = self.sm.master_root / 'pub-dv'
        pub_mdir.mkdir(parents=True, exist_ok=True)
        for tbl in ('systemLive2ds', 'gameCharacters', 'character2ds', 'costume2ds'):
            (pub_mdir / f'{tbl}.json').write_text(json.dumps(self.rows if tbl == 'systemLive2ds' else []), encoding='utf-8')
        (self.sm.manifest_root / 'pub-av.bin').write_bytes(encode_packed({'bundles': {'live2d/model/a': {'hash': 'h1'}}}))
        self.sm.public_version_info = {'dataVersion': 'pub-dv', 'assetVersion': 'pub-av'}
        self.sm.public_asset_base_url = 'https://cdn.example/pub/'
        self.sm._save_session_to_disk()

        # Reload in local snapshot mode (session lacks appHash and manifest.json lacks appHash)
        local_sm = SourceManager(self.root, self.server)
        local_sm.sync_local_server()
        local_sm.asset_base_url = 'https://cdn.example/local/'
        local_sm.asset_index = {'live2d/model/missing': {'hash': 'h2'}}
        get.side_effect = [
            json.dumps({'appVersion': '7.2.0', 'appHash': 'resolved-hash', 'dataVersion': '7.2.0.1', 'assetVersion': '7.2.0.1'}).encode(),
            b'bundle-bytes',
        ]
        self.assertEqual(local_sm.get_bundle_bytes('live2d/model/missing'), b'bundle-bytes')
        post_cookie.assert_called_once_with('7.2.0', 'resolved-hash')

        # Reload from disk to confirm session.json preserved public_version_info + cookie_app_hash
        reloaded = SourceManager(self.root, self.server)
        self.assertEqual(reloaded.cookie_app_hash, 'resolved-hash')
        self.assertTrue(reloaded.load_cached_public())
        self.assertEqual(reloaded.mode, 'public')
        self.assertEqual(reloaded.version_info['dataVersion'], 'pub-dv')
        self.assertEqual(reloaded.asset_base_url, 'https://cdn.example/pub/')

        # Switching back to cached public data requires zero network calls
        get.reset_mock()
        get.side_effect = AssertionError('should not hit network on cached public switch')
        self.assertTrue(local_sm.load_cached_public())
        self.assertEqual(local_sm.mode, 'public')
        self.assertEqual(local_sm.version_info['dataVersion'], 'pub-dv')
        self.assertEqual(local_sm.asset_base_url, 'https://cdn.example/pub/')

    def test_http_get_decompresses_gzip(self):
        payload = json.dumps({'ok': True, 'items': list(range(50))}).encode('utf-8')
        gz = gzip.compress(payload)

        class FakeResp(io.BytesIO):
            headers = {'Content-Encoding': 'gzip'}
            def __enter__(self): return self
            def __exit__(self, *args): return False

        with patch('sources.urllib.request.urlopen', return_value=FakeResp(gz)):
            self.assertEqual(sources._http_get('https://example.com/test.json'), payload)
