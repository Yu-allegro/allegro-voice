import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from exporter import choose_h264
from pjsk_crypto import encode_packed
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
