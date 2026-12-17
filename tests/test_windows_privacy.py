"""Synthetic Win32 probes. No desktop access or live screenshot collection."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from openrelife import utils


def test_windows_self_capture():
    assert utils.is_self_capture("OpenReLife.EXE", "")
    assert not utils.is_self_capture("other-openrelife.exe", "")


@pytest.mark.parametrize("last,now,active", [
    (100, 5099, True), (100, 5100, False), (2**32 - 100, 50, True),
    (2**32 - 5000, 50, False), (-50, 25, True),
])
def test_windows_ticks(monkeypatch, last, now, active):
    monkeypatch.setattr(utils, "_windows_input_desktop_available", lambda: True)
    monkeypatch.setattr(utils, "win32api", SimpleNamespace(
        GetLastInputInfo=lambda: last, GetTickCount=lambda: now))
    assert utils.is_user_active_windows() is active


def test_windows_idle_unknown_or_locked(monkeypatch):
    monkeypatch.setattr(utils, "_windows_input_desktop_available", lambda: True)
    monkeypatch.setattr(utils, "win32api", None)
    assert not utils.is_user_active_windows()
    monkeypatch.setattr(utils, "win32api", SimpleNamespace(GetLastInputInfo=lambda: 1, GetTickCount=lambda: 2))
    for check in [lambda: False, Mock(side_effect=PermissionError)]:
        monkeypatch.setattr(utils, "_windows_input_desktop_available", check)
        assert not utils.is_user_active_windows()


@pytest.mark.parametrize("title,visible,minimized,blocked", [
    ("Bank - InPrivate - Microsoft Edge", True, False, True),
    ("Notes (In incognito)", True, False, True),
    ("Notes — Navigation privée — Firefox", True, False, True),
    ("Page (Navigazione anonima)", True, False, True),
    ("", True, False, True), ("Ordinary", True, False, False),
    ("InPrivate", True, True, False), ("InPrivate", False, False, False),
])
def test_unfocused_private_window(monkeypatch, title, visible, minimized, blocked):
    gui = SimpleNamespace(
        EnumWindows=lambda cb, data: [cb(hwnd, data) for hwnd in (1, 2)],
        IsWindowVisible=lambda hwnd: hwnd == 1 or visible,
        IsIconic=lambda hwnd: hwnd == 2 and minimized,
        GetWindowText=lambda hwnd: title if hwnd == 2 else "Public",
    )
    monkeypatch.setattr(utils, "win32gui", gui)
    monkeypatch.setattr(utils, "win32process", SimpleNamespace(GetWindowThreadProcessId=lambda hwnd: (1, hwnd)))
    monkeypatch.setattr(utils, "psutil", SimpleNamespace(Process=lambda pid: SimpleNamespace(
        name=lambda: "MsEdge.EXE" if pid == 2 else "notepad.exe")))
    assert utils._windows_browser_capture_blocked() is blocked


def test_windows_privacy_api_errors_block(monkeypatch):
    monkeypatch.setattr(utils, "win32gui", None)
    assert utils._windows_browser_capture_blocked()
    monkeypatch.setattr(utils, "win32gui", SimpleNamespace(
        EnumWindows=lambda cb, data: cb(1, data), IsWindowVisible=Mock(side_effect=PermissionError)))
    assert utils._windows_browser_capture_blocked()


@pytest.mark.parametrize("platform,primary_color", [
    ("win32", [255, 0, 0]), ("linux", [0, 0, 255]),
])
def test_monitor_selection_and_mss_color_order(monkeypatch, platform, primary_color):
    from unittest.mock import MagicMock
    import numpy as np
    from openrelife import screenshot as sc

    # MSS puts the combined desktop first. The left display is enumerated before the primary.
    displays = [
        dict(left=-1920, top=0, width=4480, height=1440),
        dict(left=-1920, top=0, width=1920, height=1080),
        dict(left=0, top=0, width=2560, height=1440),
    ]
    context = MagicMock()
    grab = Mock(side_effect=lambda m: np.array(
        [[[0, 0, 255, 0] if m is displays[2] else [255, 0, 0, 0]]], dtype=np.uint8))
    context.__enter__.return_value = SimpleNamespace(monitors=displays, grab=grab)
    monkeypatch.setattr(sc, "_sys", SimpleNamespace(platform=platform))
    monkeypatch.setattr(sc.mss, "mss", lambda: context)
    for primary, colors in [(True, [primary_color]), (False, [[0, 0, 255], [255, 0, 0]])]:
        monkeypatch.setattr(sc.args, "primary_monitor_only", primary)
        grab.reset_mock()
        assert [img[0, 0].tolist() for img in sc._take_screenshots_mss()] == colors
        if primary:
            grab.assert_called_once_with(displays[2 if platform == "win32" else 1])


@pytest.mark.parametrize("origins", [[], [(-100, 0)], [(0, 0), (0, 0)]])
def test_windows_primary_only_skips_ambiguous_layout(monkeypatch, origins):
    from unittest.mock import MagicMock
    from openrelife import screenshot as sc

    context = MagicMock()
    desktop = context.__enter__.return_value
    desktop.monitors = [dict(left=0, top=0)] + [dict(left=x, top=y) for x, y in origins]
    monkeypatch.setattr(sc, "_sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(sc.args, "primary_monitor_only", True)
    monkeypatch.setattr(sc.mss, "mss", lambda: context)
    assert sc.take_screenshots() == []
    desktop.grab.assert_not_called()


def test_monitor_resize_is_a_change():
    import numpy as np
    from openrelife import screenshot as sc

    before = np.zeros((270, 480, 3), dtype=np.uint8)
    after = np.zeros((270, 432, 3), dtype=np.uint8)
    assert not sc.is_similar(after, before)


@pytest.mark.parametrize("level,state,flags,length,allowed", [
    (1, 0, 1, 20, True), (1, 0, 0, 20, False), (1, 0, -1, 20, False),
    (1, 4, 1, 20, False), (2, 0, 1, 20, False), (1, 0, 1, 16, False),
])
def test_windows_session_flags(monkeypatch, level, state, flags, length, allowed):
    import ctypes

    data = (ctypes.c_uint32 * 5)(level, 0, 3, state, flags)

    def query(server, session, kind, output, size):
        assert (server, session, kind) == (None, 0xFFFFFFFF, 25)
        ctypes.cast(output, ctypes.POINTER(ctypes.c_void_p))[0] = ctypes.addressof(data)
        ctypes.cast(size, ctypes.POINTER(ctypes.c_uint32))[0] = length
        return 1

    wts = SimpleNamespace(WTSQuerySessionInformationW=query, WTSFreeMemory=Mock())
    monkeypatch.setattr(ctypes, 'WinDLL', lambda name: wts, raising=False)
    assert utils._windows_session_unlocked() is allowed
    wts.WTSFreeMemory.assert_called_once()
    assert wts.WTSFreeMemory.call_args.args[0].value == ctypes.addressof(data)


def test_locked_session_blocks_even_with_recent_activity(monkeypatch):
    monkeypatch.setattr(utils, 'win32api', SimpleNamespace(GetLastInputInfo=lambda: 1, GetTickCount=lambda: 2))
    monkeypatch.setattr(utils, '_windows_session_unlocked', lambda: False)
    assert not utils.is_user_active_windows()
