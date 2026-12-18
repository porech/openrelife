"""Windows launcher discovery does not require starting the user's CLI."""
import os
from pathlib import Path

import pytest

from openrelife import windows_commands


def test_missing_hermes_is_distinct_from_invalid_arguments(monkeypatch, tmp_path):
    monkeypatch.setattr(windows_commands, 'search_path', lambda: [tmp_path])
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    with pytest.raises(ValueError, match='could not find Hermes'):
        windows_commands.resolve_hermes('hermes')
    with pytest.raises(ValueError, match='without arguments'):
        windows_commands.resolve_hermes('hermes --help')
    exe = tmp_path / 'hermes-agent/.venv/Scripts/hermes.exe'
    exe.parent.mkdir(parents=True)
    exe.touch()
    assert windows_commands.resolve_hermes('hermes') == str(exe)


def test_native_command_or_known_npm_entrypoint_only(monkeypatch, tmp_path):
    folder = tmp_path / 'Programs à'
    folder.mkdir()
    monkeypatch.setattr(windows_commands, 'search_path', lambda: [folder])
    monkeypatch.chdir(tmp_path)
    Path('codex.exe').touch()
    assert not windows_commands.resolve('codex')
    (folder / 'codex.cmd').touch()
    assert not windows_commands.resolve('codex')
    entry = folder / 'node_modules/@openai/codex/bin/codex.js'
    entry.parent.mkdir(parents=True)
    entry.touch()
    (folder / 'node.exe').touch()
    assert windows_commands.resolve('codex') == [str(folder / 'node.exe'), str(entry)]
    (folder / 'codex.exe').touch()
    assert windows_commands.resolve('codex') == [str(folder / 'codex.exe')]
    assert not windows_commands.resolve('other.cmd')


def test_claude_npm_native_and_legacy_launchers(monkeypatch, tmp_path):
    monkeypatch.setattr(windows_commands, 'search_path', lambda: [tmp_path])
    shim = tmp_path / 'claude.cmd'
    shim.touch()
    package = tmp_path / 'node_modules/@anthropic-ai/claude-code'
    (package / 'bin').mkdir(parents=True)
    js, exe = package / 'cli.js', package / 'bin/claude.exe'
    node = tmp_path / 'node.exe'
    assert not windows_commands.resolve('claude')
    js.touch()
    node.touch()
    assert windows_commands.resolve('claude') == [str(node), str(js)]
    exe.touch()
    assert windows_commands.resolve('claude') == [str(exe)]
    assert windows_commands.resolve(str(shim)) == [str(exe)]
    assert not windows_commands.resolve('unrelated.cmd')


@pytest.mark.skipif(os.name != 'nt', reason='Windows extended paths')
def test_remove_long_cli_log_path(tmp_path):
    from openrelife.agent import _remove_workspace

    workspace = tmp_path / 'workspace'
    log = Path('\\\\?\\' + str(workspace)) / 'cache' / ('a' * 128) / ('b' * 128) / 'mcp-log.jsonl'
    log.parent.mkdir(parents=True)
    log.write_text('test')
    _remove_workspace(workspace)
    assert not workspace.exists()


def test_codex_explicit_exec_key_uses_disposable_home(monkeypatch, tmp_path):
    profile, workspace = tmp_path / 'user', tmp_path / 'run'
    monkeypatch.setenv('CODEX_HOME', str(profile))
    monkeypatch.delenv('CODEX_API_KEY', raising=False)
    assert windows_commands.environment('codex', workspace)['CODEX_HOME'] == str(profile)
    monkeypatch.setenv('CODEX_API_KEY', 'synthetic-only')
    assert windows_commands.environment('codex', workspace)['CODEX_HOME'] == str(workspace)
    assert 'CODEX_API_KEY' not in windows_commands.environment('claude', workspace)
    assert 'CODEX_API_KEY' not in windows_commands.environment('custom', workspace)
