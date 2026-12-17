"""Tests for on-demand (dwell-triggered) single-frame OCR helper."""
import os
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

import openrelife.screenshot as sc


def test_ocr_one_frame_missing_file_returns_none():
    """If the screenshot for a timestamp is gone, OCR is a no-op returning None
    (the endpoint turns this into a 404 rather than crashing)."""
    with tempfile.TemporaryDirectory() as d:
        with patch.object(sc, 'screenshots_path', d):
            assert sc.ocr_one_frame(99999999, use_apple_vision=False) is None


def test_disabled_mode_keeps_pending_frame_without_dwell_ocr(monkeypatch):
    from openrelife import app as module
    from types import SimpleNamespace
    monkeypatch.setattr(module, 'get_entry_by_timestamp', lambda ts: SimpleNamespace(text=None))
    monkeypatch.setattr(sc, 'ocr_compute_mode', 'disabled')
    with patch.object(sc, '_run_ocr_subprocess') as worker, patch.object(sc, 'ocr_one_frame') as inline:
        response = module.app.test_client().post('/api/ocr-now/123')
        assert response.status_code == 503
        assert 'disabled' in response.get_json()['error']
        worker.assert_not_called()
        inline.assert_not_called()


def test_windows_native_worker_failure_does_not_stop_viewer(tmp_path, monkeypatch):
    from openrelife import app as module, database
    from types import SimpleNamespace
    monkeypatch.setattr(sc, '_sys', SimpleNamespace(platform='win32'))
    monkeypatch.setattr(sc, 'screenshots_path', str(tmp_path))
    monkeypatch.setattr(sc, 'ocr_compute_mode', 'smart')
    (tmp_path / '123.webp').write_bytes(b'fixture')
    monkeypatch.setattr(module, 'get_entry_by_timestamp', lambda ts: SimpleNamespace(text=None))
    row = SimpleNamespace(text=None, words_coords=[])
    monkeypatch.setattr(database, 'get_entry_by_timestamp', lambda ts: row)
    client = module.app.test_client()
    with patch.object(sc, '_run_ocr_subprocess', side_effect=[
            (False, 0xC0000409), (True, 1), (False, 0), (False, 0)]) as worker:
        for _ in range(3):
            assert client.post('/api/ocr-now/123').status_code == 503
            assert client.get('/api/recording-status').status_code == 200
        row.text = 'ORANGE'
        assert client.post('/api/ocr-now/123').get_json()['text'] == 'ORANGE'
        worker.assert_called_with([123], 2, False, timeout=600)


def test_ocr_worker_timeout_includes_windows_startup_without_shortening_large_batches(monkeypatch):
    from types import SimpleNamespace
    for platform, minimum in [('win32', 600), ('darwin', 120), ('linux', 120)]:
        monkeypatch.setattr(sc, '_sys', SimpleNamespace(platform=platform))
        assert sc._ocr_worker_timeout(1) == minimum
        assert sc._ocr_worker_timeout(100) == 1000
