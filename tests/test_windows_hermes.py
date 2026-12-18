"""Windows-only tests with a synthetic store and no provider credentials."""
import json
import os
from pathlib import Path
import subprocess
import sys
import threading

import pytest

pytestmark = pytest.mark.skipif(sys.platform != 'win32', reason='Windows mandatory integrity and Job Object')


def test_windows_hermes_job_and_archive(tmp_path, monkeypatch):
    from openrelife import windows_hermes
    from openrelife.windows_process import WindowsProcess

    archive = tmp_path / 'Archive à'
    archive.mkdir()
    (archive / 'canary.txt').write_text('unchanged')
    # A permissive discretionary ACL must not defeat the integrity boundary.
    subprocess.run(['icacls', str(archive), '/grant', '*S-1-1-0:(OI)(CI)M', '/T'],
                   check=True, stdout=subprocess.DEVNULL)
    workspace = tmp_path / 'scratch'
    workspace.mkdir()
    windows_hermes.check_archive(archive, workspace, threading.Event())
    probe = Path(__file__).with_name('fixtures') / 'windows_integrity.py'

    def probe_command(command, directory, server, env):
        env.update(PYTHONUTF8='1', TEMP=str(directory), TMP=str(directory))
        return [sys.executable, '-I', '-B', str(probe), str(archive)]

    monkeypatch.setattr(windows_hermes, 'launch', probe_command)
    process = WindowsProcess([sys.executable], workspace, {}, hermes=True)
    timer = threading.Timer(45, process.stop_tree)
    timer.start()
    try:
        process.stdin.close()
        output = process.stdout.read()
        assert process.wait() == 0, process.stderr.read()
        assert output.splitlines().count('write denied') == 2, output
        assert (workspace / 'scratch.txt').read_text() == 'allowed'
    finally:
        timer.cancel()
        process.close()
    assert (archive / 'canary.txt').read_text() == 'unchanged'
    assert not (archive / 'unexpected.txt').exists()


def test_windows_hermes_rejects_low_integrity_storage(tmp_path):
    from openrelife import windows_hermes

    archive = tmp_path / 'archive'
    archive.mkdir()
    target = archive / 'low.txt'
    target.touch()
    subprocess.run(['icacls', str(target), '/setintegritylevel', 'L'], check=True, stdout=subprocess.DEVNULL)
    with pytest.raises(PermissionError):
        windows_hermes.check_archive(archive, tmp_path / 'workspace', threading.Event())


def test_windows_hermes_config(tmp_path, monkeypatch):
    from openrelife import windows_hermes

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    provider = dict(provider='custom', default='test', base_url='http://127.0.0.1:1234/v1', api_key='synthetic-key')
    original = json.dumps(dict(model=provider, mcp_servers={'other': {}}, plugins={'enabled': ['other']}))
    (tmp_path / 'config.yaml').write_text(original)
    workspace = tmp_path / 'isolated'
    workspace.mkdir()
    command = tmp_path / 'test folder' / 'hermes.exe'
    command.parent.mkdir()
    command.touch()
    from openrelife.windows_commands import resolve_hermes
    assert resolve_hermes(f'"{command}"') == str(command)
    with pytest.raises(ValueError, match='arguments'):
        resolve_hermes(f'"{command}" --help')
    with pytest.raises(ValueError):
        resolve_hermes('cmd.exe')
    with pytest.raises(ValueError):
        resolve_hermes(r'.\hermes.exe')
    env = {}
    argv = windows_hermes.launch([str(command)], workspace, {'command': 'fixture'}, env)
    assert argv[1:] == ['chat', '-t', 'openrelife', '-Q', '--query-file', '-']
    assert env['OPENAI_API_KEY'] == 'synthetic-key'
    config = (Path(env['HERMES_HOME']) / 'config.yaml').read_text()
    assert 'synthetic-key' not in config and 'other' not in config
    assert (tmp_path / 'config.yaml').read_text() == original
    assert list(json.loads(config)['mcp_servers']) == ['openrelife']


    provider.pop('api_key')
    monkeypatch.setenv('OPENAI_API_KEY', 'unrelated-secret')
    (tmp_path / 'config.yaml').write_text(json.dumps({'model': provider}))
    other = tmp_path / 'other'
    other.mkdir()
    env = {}
    windows_hermes.launch([str(command)], other, {}, env)
    assert 'OPENAI_API_KEY' not in env
    provider['base_url'] = 'http://example.invalid/v1'
    (tmp_path / 'config.yaml').write_text(json.dumps({'model': provider}))
    with pytest.raises(ValueError):
        windows_hermes.launch([str(command)], tmp_path, {}, {})
