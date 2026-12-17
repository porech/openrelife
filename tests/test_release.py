"""Distribution checks use synthetic files and never publish."""
import hashlib
import json
import shutil

import pytest

from ci.release import ROOT, check_tag, checksums, version


def test_manifest_versions_agree(tmp_path):
    assert version().startswith("1.1.")
    (tmp_path / "electron-app").mkdir()
    for name in ("pyproject.toml", "electron-app/package.json", "electron-app/package-lock.json"):
        shutil.copy(ROOT / name, tmp_path / name)
    (tmp_path / "electron-app/package.json").write_text(json.dumps({"version": "0.0.0"}))
    with pytest.raises(ValueError):
        version(tmp_path)


def test_next_stable_tag_only():
    tags = ["v1.1.0-1", "v1.1.8", "v1.1.21", "v1.1.22"]
    check_tag("v1.1.22", "1.1.22", tags)
    for tag in ("v1.1.21", "v1.1.23", "v1.1.22-rc1", "v1.1.022", "v1.2.0"):
        with pytest.raises(ValueError):
            check_tag(tag, tag[1:], tags[:-1])
    with pytest.raises(ValueError):
        check_tag("v1.1.22", "1.1.21", tags)


def test_only_complete_desktop_sets_get_a_checksum(tmp_path):
    first = tmp_path / "OpenReLife-1.1.22-arm64.dmg"
    first.write_bytes(b"arm")
    with pytest.raises(ValueError):
        checksums(tmp_path, "1.1.22")
    second = tmp_path / "OpenReLife-1.1.22.dmg"
    second.touch()
    with pytest.raises(ValueError):
        checksums(tmp_path, "1.1.22")
    second.write_bytes(b"intel")
    with pytest.raises(ValueError):
        checksums(tmp_path, "1.1.22")
    windows = tmp_path / "OpenReLife-1.1.22-windows-x64.zip"
    windows.write_bytes(b"windows")
    preview = tmp_path / "experimental.zip"
    preview.touch()
    with pytest.raises(ValueError):
        checksums(tmp_path, "1.1.22")
    preview.unlink()
    checksums(tmp_path, "1.1.22")
    assert (tmp_path / "SHA256SUMS").read_text().splitlines() == [
        f"{hashlib.sha256(asset.read_bytes()).hexdigest()}  {asset.name}" for asset in (first, windows, second)
    ]
