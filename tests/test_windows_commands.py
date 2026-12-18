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


def test_installed_cli_inherits_user_environment_without_desktop_secrets(monkeypatch, tmp_path):
    for name in ('CODEX_HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'OTHER_CLI_HOME', 'HOME', 'XDG_CACHE_HOME'):
        monkeypatch.setenv(name, str(tmp_path / name))
    monkeypatch.setenv('CODEX_API_KEY', 'synthetic-only')
    monkeypatch.setenv('OPENRELIFE_CONTROL_TOKEN', 'desktop-only')
    for hermes in (False, True):
        env = windows_commands.environment(hermes=hermes)
        for name in ('CODEX_HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'OTHER_CLI_HOME', 'HOME', 'XDG_CACHE_HOME'):
            assert env[name] == str(tmp_path / name)
        assert 'OPENRELIFE_CONTROL_TOKEN' not in env
        assert ('CODEX_API_KEY' in env) != hermes


def test_windows_hermes_accepts_single_question_flags_before_or_after_chat():
    for args in (['--provider', 'custom', '-m', 'test-large', 'chat', '-q'],
                 ['chat', '--provider', 'custom', '--model', 'test-large', '--query'],
                 ['--provider', 'custom', '-m', 'test-large']):
        assert windows_commands.hermes_options(args) == {'provider': 'custom', 'model': 'test-large'}
    for args in (['-q', 'literal'], ['--api-key', 'secret'], ['--provider'], ['-m', '-q'],
                 ['chat', '-m', 'one', '-m', 'two'], ['--base-url', 'https://other.invalid']):
        with pytest.raises(ValueError):
            windows_commands.hermes_options(args)
    assert windows_commands.is_hermes_query(['hermes.exe', 'chat', '-q'])
    assert not windows_commands.is_hermes_query(['other.exe', 'chat', '-q'])
    assert not windows_commands.is_hermes_query(['hermes', 'chat', '-q', 'literal'])


def test_hermes_windows_config_discovery_prefers_explicit_then_appdata(tmp_path, monkeypatch):
    monkeypatch.delenv('HERMES_HOME', raising=False)
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    local = tmp_path / 'AppData/Local/hermes'
    legacy = tmp_path / '.hermes'
    monkeypatch.setenv('LOCALAPPDATA', str(local.parent))
    local.mkdir(parents=True)
    legacy.mkdir()
    (legacy / 'config.yaml').touch()
    assert windows_commands.hermes_home() == legacy
    (local / 'config.yaml').touch()
    assert windows_commands.hermes_home() == local
    monkeypatch.setenv('HERMES_HOME', str(tmp_path / 'explicit'))
    assert windows_commands.hermes_home() == tmp_path / 'explicit'


def test_unlisted_npm_agent_does_not_require_a_preset(monkeypatch, tmp_path):
    monkeypatch.setattr(windows_commands, 'search_path', lambda: [tmp_path])
    (tmp_path / 'node.exe').touch()
    shim = tmp_path / 'newagent.cmd'
    entry = tmp_path / 'node_modules/@vendor/my-agent/cli.mjs'
    entry.parent.mkdir(parents=True)
    entry.touch()
    shim.write_text(r'@"%_prog%" "%dp0%\node_modules\@vendor\my-agent\cli.mjs" %*')
    assert windows_commands.resolve('newagent') == [str(tmp_path / 'node.exe'), str(entry)]
    shim.write_text(r'@echo "%dp0%\node_modules\..\escape.js" %*')
    (tmp_path / 'escape.js').touch()
    assert not windows_commands.resolve('newagent')
