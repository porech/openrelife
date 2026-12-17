"""Exercise capture races with synthetic pixels and the public viewer-state API."""
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest


class StopCapture(BaseException):
    pass


def test_viewer_api_rejects_out_of_order_updates(monkeypatch):
    from openrelife import app as module, screenshot as sc
    monkeypatch.setattr(sc, 'viewer_open', False)
    monkeypatch.setattr(sc, '_viewer_revision', -1)
    monkeypatch.setattr(sc, '_viewer_generation', 0)
    client = module.app.test_client()
    assert client.post('/api/viewer-open', json={'open': True, 'revision': 3}).get_json()['viewer_open']
    assert client.post('/api/viewer-open', json={'open': False, 'revision': 2}).get_json()['viewer_open']
    assert client.post('/api/viewer-open', json={'open': False, 'revision': 3}).get_json()['viewer_open']
    assert not client.post('/api/viewer-open', json={'open': False, 'revision': 4}).get_json()['viewer_open']
    assert client.post('/api/viewer-open', json={'open': False, 'revision': True}).status_code == 400


@pytest.mark.parametrize('transition', ['open', 'open-close', 'self-focus', 'processing', 'already-open', 'resume', 'private', 'pause'])
def test_viewer_transitions_never_persist_app_pixels(tmp_path, monkeypatch, transition):
    from openrelife import app as module, screenshot as sc

    monkeypatch.setattr(sc, 'viewer_open', transition in ('already-open', 'resume'))
    monkeypatch.setattr(sc, '_viewer_generation', 0)
    monkeypatch.setattr(sc, 'screenshots_path', str(tmp_path))
    monkeypatch.setattr(sc, 'has_screen_permission', lambda: True)
    monkeypatch.setattr(sc, '_ocr_guard', SimpleNamespace(capture_available=lambda: True))
    monkeypatch.setattr(sc, 'is_recording_paused', False)
    monkeypatch.setattr(sc, 'skip_incognito_recording', False)
    monkeypatch.setattr(sc, 'is_user_active', lambda: True)
    monkeypatch.setattr(sc, 'screenshot_quality', 'high')
    if transition == 'private':
        monkeypatch.setattr(sc, '_sys', SimpleNamespace(platform='win32'))
        monkeypatch.setattr(sc, 'skip_incognito_recording', True)
        monkeypatch.setattr(sc, 'is_browser_incognito', Mock(side_effect=[False, True]))
    state = {'app': 'Notes', 'title': 'Synthetic document'}
    monkeypatch.setattr(sc, 'get_active_app_name', lambda: state['app'])
    monkeypatch.setattr(sc, 'get_active_window_title', lambda: state['title'])
    saved = Mock()
    monkeypatch.setattr(sc, 'insert_entry_stub', saved)
    monkeypatch.setattr(sc, '_ocr_queue', Mock())
    client = module.app.test_client()

    def viewer(open_):
        response = client.post('/api/viewer-open', json={'open': open_})
        assert response.status_code == 200
        assert client.get('/api/recording-status').get_json()['viewer_open'] is open_

    def capture():
        if transition in ('open', 'open-close'):
            viewer(True)
            if transition == 'open-close':
                viewer(False)
        if transition == 'pause':
            sc.set_recording_paused(True)
        if transition == 'self-focus':
            state['app'], state['title'] = 'OpenReLife', 'OpenReLife'
        return [np.zeros((32, 32, 3), dtype=np.uint8)]

    take = Mock(side_effect=capture)
    monkeypatch.setattr(sc, 'take_screenshots', take)

    def similar(*_):
        if transition == 'processing':
            viewer(True)
        return False

    monkeypatch.setattr(sc, 'is_similar', similar)
    permission_checks = 0

    def permission():
        nonlocal permission_checks
        permission_checks += 1
        if permission_checks > (2 if transition == 'resume' else 1):
            raise StopCapture()
        return True

    monkeypatch.setattr(sc, 'has_screen_permission', permission)

    def sleep(seconds):
        if transition == 'resume' and sc.get_viewer_open():
            viewer(False)
            return
        raise StopCapture()

    monkeypatch.setattr(sc.time, 'sleep', sleep)
    with pytest.raises(StopCapture):
        sc.record_screenshots_thread()
    if transition == 'resume':
        assert len(list(tmp_path.glob('*.webp'))) == 1
        saved.assert_called_once()
    else:
        assert not list(tmp_path.glob('*.webp'))
        saved.assert_not_called()
        sc._ocr_queue.put_nowait.assert_not_called()
    if transition == 'already-open':
        take.assert_not_called()


@pytest.mark.parametrize("platform", ["win32", "linux", "darwin"])
def test_empty_viewer_has_platform_controls_and_no_image_request(monkeypatch, platform):
    from openrelife import app as module
    monkeypatch.setattr(module, "sys", SimpleNamespace(platform=platform))
    monkeypatch.setattr(module, "get_timestamps", lambda: [])
    monkeypatch.setattr(module, "get_entries_metadata", lambda: [])
    response = module.app.test_client().get("/")
    assert response.status_code == 200
    html = response.get_data(as_text=True)
    assert 'id="screenshot" hidden' in html
    assert 'disabled max="0" value="0"' in html
    assert 'No screenshots yet' in html
    assert '/static/.webp' not in html
    assert ('data-settings-section="permissions"' in html) == (platform == 'darwin')
    if platform == "darwin":
        assert "⌘ ⇧ Space" in html and "⌘Enter" in html
    else:
        assert "Ctrl+Shift+Space" in html and "Ctrl+Enter" in html and "Ctrl+F" in html
        assert "⌘" not in html and "your Mac" not in html


@pytest.mark.parametrize('delay_us', [0, 17_574_875])
def test_monitor_timestamps_ignore_write_latency(tmp_path, monkeypatch, delay_us):
    from openrelife import database, screenshot as sc

    monkeypatch.setattr(database, 'db_path', str(tmp_path / 'recall.db'))
    database.create_db()
    monkeypatch.setattr(sc, 'screenshots_path', str(tmp_path))
    monkeypatch.setattr(sc, 'viewer_open', False)
    monkeypatch.setattr(sc, 'is_recording_paused', False)
    monkeypatch.setattr(sc, 'skip_incognito_recording', False)
    monkeypatch.setattr(sc, 'has_screen_permission', lambda: True)
    monkeypatch.setattr(sc, 'is_user_active', lambda: True)
    monkeypatch.setattr(sc, '_ocr_guard', SimpleNamespace(capture_available=lambda: True))
    monkeypatch.setattr(sc, 'get_active_app_name', lambda: 'Notes')
    monkeypatch.setattr(sc, 'get_active_window_title', lambda: 'Synthetic document')
    monkeypatch.setattr(sc, 'screenshot_quality', 'high')
    monkeypatch.setattr(sc, '_ocr_queue', Mock())

    # The middle display stays unchanged. After the first write, the clock
    # either has not ticked yet or has advanced by a slow disk operation.
    blank = np.zeros((32, 32, 3), dtype=np.uint8)
    grabs = [[blank] * 3, [blank + 80, blank, blank + 160]]
    monkeypatch.setattr(sc, 'take_screenshots', Mock(side_effect=grabs))
    monkeypatch.setattr(sc, 'is_similar', np.array_equal)
    start = 1_797_410_700_000_000
    now = start

    def insert(*args):
        nonlocal now
        database.insert_entry_stub(*args)
        now += delay_us

    monkeypatch.setattr(sc, 'insert_entry_stub', insert)
    clock = SimpleNamespace(time=lambda: now / 1_000_000, time_ns=lambda: now * 1000,
                            sleep=Mock(side_effect=[None, StopCapture()]))
    monkeypatch.setattr(sc, 'time', clock)
    with pytest.raises(StopCapture):
        sc.record_screenshots_thread()

    expected = [start, start + 2]
    assert database.get_timestamps() == expected[::-1]
    assert sorted(int(p.stem) for p in tmp_path.glob('*.webp')) == expected
    assert [c.args[0] for c in sc._ocr_queue.put_nowait.call_args_list] == expected
