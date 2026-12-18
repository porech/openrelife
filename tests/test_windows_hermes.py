"""Windows-only tests with a synthetic store and no provider credentials."""
import json
import os
from pathlib import Path
import subprocess
import sys
import threading

import pytest

pytestmark = pytest.mark.skipif(sys.platform != 'win32', reason='Windows mandatory integrity and Job Object')


def test_windows_job_inherits_identity_and_profile(tmp_path, monkeypatch):
    from openrelife.windows_commands import environment
    from openrelife.windows_process import WindowsProcess

    cache = tmp_path / 'Cache à'
    cache.mkdir()
    monkeypatch.setenv('SYNTHETIC_AGENT_CACHE', str(cache))
    workspace = tmp_path / 'scratch'
    workspace.mkdir()
    probe = Path(__file__).with_name('fixtures') / 'windows_integrity.py'
    command = [sys.executable, '-I', '-B', str(probe)]
    expected = subprocess.check_output(command, text=True)
    (cache / 'session.txt').unlink()
    process = WindowsProcess(command, workspace, {}, environment=environment())
    timer = threading.Timer(45, process.stop_tree)
    timer.start()
    try:
        process.stdin.close()
        output = process.stdout.read()
        assert process.wait() == 0, process.stderr.read()
        assert json.loads(output) == json.loads(expected)
        assert (cache / 'session.txt').read_text() == 'allowed'
    finally:
        timer.cancel()
        process.close()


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


def test_windows_hermes_overrides_and_writable_profile(tmp_path, monkeypatch):
    from openrelife.windows_hermes import launch

    home = tmp_path / 'real-home'
    home.mkdir()
    monkeypatch.setenv('HERMES_HOME', str(home))
    monkeypatch.delenv('CUSTOM_BASE_URL', raising=False)
    monkeypatch.delenv('CUSTOM_API_KEY', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'unrelated-secret')
    original = json.dumps({'model': {'provider': 'openai', 'default': 'previous',
                                    'api_key': 'other-key', 'base_url': 'https://other.invalid'}})
    (home / 'config.yaml').write_text(original)
    (home / '.env').write_text('CUSTOM_BASE_URL=http://127.0.0.1:1234/v1\nCUSTOM_API_KEY=synthetic-key\n')
    env = {}
    workspace = tmp_path / 'workspace'
    args = launch(['hermes.exe', '--provider', 'custom', '-m', 'demo-large', 'chat', '-q'], workspace, {}, env)
    assert args == ['hermes.exe', 'chat', '--provider', 'custom', '-m', 'demo-large',
                    '-t', 'openrelife', '-Q', '--query-file', '-']
    assert Path(env['HERMES_HOME']).is_relative_to(workspace)
    for name in ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'XDG_CACHE_HOME', 'HOME']:
        assert name not in env
    assert env['OPENAI_API_KEY'] == 'synthetic-key'
    config = (Path(env['HERMES_HOME']) / 'config.yaml').read_text()
    assert 'synthetic-key' not in config and 'other-key' not in config
    assert json.loads(config)['model']['default'] == 'demo-large'
    assert (home / 'config.yaml').read_text() == original


def test_windows_no_cross_endpoint_key_when_custom_url_is_missing(tmp_path, monkeypatch):
    from openrelife.windows_hermes import launch

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.delenv('CUSTOM_BASE_URL', raising=False)
    monkeypatch.delenv('CUSTOM_API_KEY', raising=False)
    (tmp_path / 'config.yaml').write_text(json.dumps({'model': {
        'provider': 'custom', 'default': 'previous', 'api_key': 'stale-key'}}))
    with pytest.raises(ValueError, match='CUSTOM_BASE_URL'):
        launch(['hermes.exe'], tmp_path / 'missing', {}, {})
    monkeypatch.setenv('CUSTOM_BASE_URL', 'http://localhost:1234/v1')
    env = {}
    launch(['hermes.exe'], tmp_path / 'run', {}, env)
    assert 'OPENAI_API_KEY' not in env
