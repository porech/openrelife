"""Public HTTP contract tests for archive tools and app-owned deletion."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import shlex
import time

from flask import Flask
from PIL import Image
import pytest

from openrelife import database
from openrelife.agent import register_agent_routes


def restart_api(api):
    app = Flask('restarted-agent-contract')
    service = register_agent_routes(app, api[5], 'fixture-control')
    database._delete_observers[:] = [service.invalidate]
    return app.test_client(), service


def completed_proposal(api, stamp):
    selection = tool(api, 'propose_deletion', frame_ids=[str(stamp)])
    run = next(iter(api[1].runs.values()))
    # Unit fixture for persisted response data. The real runner/restart path is
    # exercised separately through the HTTP/UI acceptance test.
    run.update(query='Select the meeting screenshot', answer='Fixture answer with evidence', state='completed', external=False)
    api[1].trace(run, {'type': 'run_finished', 'state': 'completed', 'exit_code': 0})
    return selection, run['run_id']


@pytest.fixture
def agent_api(tmp_path, monkeypatch):
    monkeypatch.setattr(database, 'db_path', str(tmp_path / 'recall.db'))
    database.create_db()
    (tmp_path / 'screenshots').mkdir()
    app = Flask('agent-contract')
    service = register_agent_routes(app, tmp_path, 'fixture-control')
    monkeypatch.setattr(database, '_delete_observers', [service.invalidate])
    client = app.test_client()
    control = {'X-OpenReLife-Control': 'fixture-control'}
    agent = {'Authorization': 'Bearer ' + service.read_token, 'X-OpenReLife-Client': 'fixture-client'}

    def insert(stamp, app='Chrome', title='Meeting', text='Leave call'):
        with database._connect() as conn:
            conn.execute('INSERT INTO entries(timestamp,app,title,text) VALUES(?,?,?,?)', (stamp, app, title, text))
        Image.new('RGB', (100, 70), 'white').save(tmp_path / 'screenshots' / f'{stamp}.webp')

    return client, service, control, agent, insert, tmp_path


def tool(api, name, **arguments):
    client, _, _, headers, _, _ = api
    response = client.post('/api/agent/tools', headers=headers, json={'tool': name, 'arguments': arguments})
    assert response.status_code == 200, response.get_json()
    result = response.get_json()
    if name == 'propose_deletion':
        return client.get('/api/agent/selections/' + result['selection_id'], headers=api[2]).get_json()
    return result


@pytest.mark.parametrize("platform", ["win32", "darwin", "linux"])
def test_mcp_settings_match_external_command(tmp_path, monkeypatch, platform):
    from types import SimpleNamespace
    from openrelife import agent

    home = tmp_path / "L'archivio è qui"
    home.mkdir()
    python = str(home / "test python")
    monkeypatch.setattr(agent, 'sys', SimpleNamespace(platform=platform, executable=python))
    service = agent.AgentService(home, 'synthetic control')
    service.publish_connection(12345)
    settings = service.settings()
    path = home / 'agent-connection.json'
    published = json.loads(path.read_text())
    command = settings['mcp_command']
    assert command == published['mcp_command']
    assert command[:3] == [python, '-I', '-B']
    assert Path(command[3]).is_absolute() and Path(command[3]).is_file()
    assert command[4:] == ['--connection', str(path.resolve())]
    line = settings['mcp_shell_command']
    assert published['read_token'] not in line
    if platform == 'win32':
        assert line.startswith("& '") and "L''archivio è qui" in line
        assert line.endswith("agent-connection.json'")
    else:
        assert shlex.split(line) == command


def test_scoped_agent_cannot_read_app_configuration_or_mutate(agent_api):
    client, service, control, agent, _, _ = agent_api
    assert client.get('/api/agent/settings', headers=agent).status_code == 403
    assert client.post('/api/delete', headers=agent, json={'timestamps': [1]}).status_code == 403
    assert client.post('/api/agent/settings', headers=agent, json={}).status_code == 403
    assert client.get('/api/agent/settings', headers=control).status_code == 200
    response = client.post('/api/agent/tools', headers=agent, json={'tool': 'delete_reviewed', 'arguments': {}})
    assert response.status_code == 400
    assert client.post('/api/agent/tools', json={'tool': 'archive_status'}).status_code == 403


def test_filters_pagination_ocr_and_temporal_neighbors(agent_api):
    _, _, _, _, insert, _ = agent_api
    base = 1_793_000_000_000_000
    insert(base, title='Telegram documentation', text='How to install Telegram')
    insert(base + 10_000_000, app='Telegram', title='Alice', text='Alice: hello')
    insert(base + 20_000_000, title='Telegram Web', text='Alice: hello')
    insert(base + 30_000_000, title='Meet', text=None)
    status = tool(agent_api, 'archive_status')
    assert status['frames'] == 4 and status['pending_ocr'] == 1
    first = tool(agent_api, 'find_frames', terms_any=['Telegram', 'Alice'], limit=1)
    assert first['total'] == 3 and first['next_offset'] == 1
    second = tool(agent_api, 'find_frames', apps=['Telegram'])
    assert second['total'] == 1 and second['frames'][0]['app'] == 'Telegram'
    title = tool(agent_api, 'find_frames', title_contains='documentation')
    assert title['total'] == 1
    pending = tool(agent_api, 'find_frames', ocr_state='pending')
    assert pending['total'] == 1 and pending['frames'][0]['ocr_state'] == 'pending'
    read = tool(agent_api, 'read_frames', frame_ids=[str(base + 10_000_000)], text_limit=3)
    assert read['frames'][0]['ocr'] == 'Ali' and read['frames'][0]['next_text_offset'] == 3
    neighbors = tool(agent_api, 'neighboring_frames', frame_id=str(base + 10_000_000), before=1, after=1)
    assert [frame['timestamp'] for frame in neighbors['frames']] == [base, base + 10_000_000, base + 20_000_000]
    assert neighbors['gaps_seconds'] == [10, 10]
    image = tool(agent_api, 'view_frame', frame_id=str(base), max_dimension=50)
    assert image['width'] == 50 and image['mime_type'] == 'image/jpeg'
    intervals = tool(agent_api, 'find_intervals', apps=['Chrome'], gap_seconds=15)
    assert len(intervals['intervals']) == 2


def test_selection_is_disjoint_frozen_adjustable_and_app_only(agent_api):
    client, service, control, agent, insert, root = agent_api
    base = 1_793_000_000_000_000
    for offset in [0, 10, 20, 30]:
        insert(base + offset * 1_000_000)
    selection = tool(agent_api, 'propose_deletion', intervals=[
        {'since': str(base), 'until': str(base + 5_000_000)},
        {'since': str(base + 20_000_000), 'until': str(base + 25_000_000)}], reason='Fixture chat frames')
    assert set(selection['frame_ids']) == {str(base), str(base + 20_000_000)}
    insert(base + 1_000_000)  # A later capture inside the original range is not added.
    payload = {'digest': selection['digest'], 'frame_ids': selection['frame_ids']}
    endpoint = f"/api/agent/selections/{selection['selection_id']}/delete"
    assert client.post(endpoint, headers=agent, json=payload).status_code == 403
    assert client.post(endpoint, headers=control, json=payload | {'frame_ids': [str(base + 10_000_000)]}).status_code == 400
    result = client.post(endpoint, headers=control, json=payload | {'frame_ids': [str(base)]})
    assert result.status_code == 200 and result.get_json()['deleted'] == [str(base)]
    with database._connect() as conn:
        stamps = {row[0] for row in conn.execute('SELECT timestamp FROM entries')}
    assert stamps == {base + 1_000_000, base + 10_000_000, base + 20_000_000, base + 30_000_000}
    assert not (root / 'screenshots' / f'{base}.webp').exists()
    assert (root / 'screenshots' / f'{base + 20_000_000}.webp').exists()


def test_replaced_image_is_preserved_and_error_is_visible(agent_api):
    client, _, control, _, insert, root = agent_api
    stamp = 1_793_000_000_000_000; insert(stamp)
    selection = tool(agent_api, 'propose_deletion', frame_ids=[str(stamp)])
    path = root / 'screenshots' / f'{stamp}.webp'
    path.write_bytes(b'replacement image')
    result = client.post(f"/api/agent/selections/{selection['selection_id']}/delete", headers=control,
        json={'digest': selection['digest'], 'frame_ids': [str(stamp)]}).get_json()
    assert not result['complete'] and result['changed'] == [str(stamp)]
    assert path.read_bytes() == b'replacement image'


def test_appending_selection_requires_preview_to_be_refreshed(agent_api):
    client, _, control, _, insert, _ = agent_api
    first = 1_793_000_000_000_000; second = first + 10_000_000
    insert(first); insert(second)
    initial = tool(agent_api, 'propose_deletion', frame_ids=[str(first)])
    expanded = tool(agent_api, 'propose_deletion', frame_ids=[str(second)], selection_id=initial['selection_id'])
    assert set(expanded['frame_ids']) == {str(first), str(second)}
    assert initial['digest'] != expanded['digest']
    response = client.post(f"/api/agent/selections/{initial['selection_id']}/delete", headers=control,
        json={'digest': initial['digest'], 'frame_ids': initial['frame_ids']})
    assert response.status_code == 400


def test_database_failure_keeps_image_and_reports_incomplete(agent_api):
    client, _, control, _, insert, root = agent_api
    stamp = 1_793_000_000_000_000; insert(stamp)
    selection = tool(agent_api, 'propose_deletion', frame_ids=[str(stamp)])
    with database._connect() as conn:
        conn.execute("CREATE TRIGGER fail_delete BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT,'fixture error'); END")
    result = client.post(f"/api/agent/selections/{selection['selection_id']}/delete", headers=control,
        json={'digest': selection['digest'], 'frame_ids': [str(stamp)]}).get_json()
    assert not result['complete'] and result['errors']
    assert (root / 'screenshots' / f'{stamp}.webp').exists()


def test_trace_records_public_tool_filters_outputs_and_failures(agent_api):
    client, service, control, agent, insert, root = agent_api
    stamp = 1_793_000_000_000_000; insert(stamp)
    result = tool(agent_api, 'find_frames', apps=['Chrome'], limit=5)
    client.post('/api/agent/tools', headers=agent, json={'tool': 'read_frames', 'arguments': {'frame_ids': []}})
    run = next(iter(service.runs.values()))
    response = client.get(f"/api/agent/runs/{run['run_id']}/trace", headers=control)
    assert response.status_code == 200
    events = [json.loads(line) for line in response.data.splitlines()]
    assert any(event['type'] == 'tool_call' and event['arguments'].get('apps') == ['Chrome'] for event in events)
    assert any(event['type'] == 'tool_result' and event['frame_ids'] == [str(stamp)] for event in events)
    output = next(event for event in events if event['type'] == 'tool_result')
    encoded = json.dumps(result, sort_keys=True).encode()
    assert output['bytes'] == len(encoded)
    assert output['output_sha256'] == hashlib.sha256(encoded).hexdigest()
    assert any(event['type'] == 'tool_error' for event in events)
    assert service.read_token.encode() not in response.data


def test_settings_validate_custom_command_and_timeout(agent_api):
    client, _, control, _, _, _ = agent_api
    assert client.post('/api/agent/settings', headers=control, json={'preset': 'custom', 'command': '', 'timeout_seconds': 20}).status_code == 400
    assert client.post('/api/agent/settings', headers=control, json={'preset': 'custom', 'command': '/bin/cat', 'timeout_seconds': 0}).status_code == 400
    result = client.post('/api/agent/settings', headers=control, json={'preset': 'custom', 'command': '/bin/cat', 'timeout_seconds': 20})
    assert result.status_code == 200 and result.get_json()['command'] == '/bin/cat'


def test_trace_redacts_credentials_and_does_not_copy_images(agent_api):
    _, service, _, _, _, root = agent_api
    run = service._new_run('Synthetic trace redaction')
    service.trace(run, {'type': 'fixture', 'argv': ['command', '--api-key', 'fixture-credential'],
                        'authorization': 'Bearer fixture-sensitive-value',
                        'payload': {'type': 'image', 'data': 'fixture-image-payload'},
                        'text': service.control_token})
    text = (root / 'agent/traces' / (run['run_id'] + '.jsonl')).read_text()
    assert 'fixture-credential' not in text and 'fixture-sensitive-value' not in text
    assert 'fixture-image-payload' not in text and service.control_token not in text
    assert 'encoded_image_sha256' in text


def test_gui_launch_path_discovers_user_cli(agent_api, monkeypatch):
    _, service, _, _, _, root = agent_api
    command = root / '.local/bin' / ('codex.exe' if os.name == 'nt' else 'codex'); command.parent.mkdir(parents=True)
    command.write_text('#!/bin/sh\nexit 0\n'); command.chmod(0o755)
    monkeypatch.setattr(Path, 'home', lambda: root)
    monkeypatch.setenv('PATH', '/usr/bin:/bin')
    assert service.settings()['available']['codex']


def test_proposal_context_survives_restart_without_resuming_commands(agent_api):
    stamp = 1_793_000_000_000_000; agent_api[4](stamp)
    selection, run_id = completed_proposal(agent_api, stamp)
    client, service = restart_api(agent_api)
    data = client.get('/api/agent/selections', headers=agent_api[2]).get_json()['selections'][0]
    assert data['run_id'] == run_id and data['context_available']
    assert data['origin_query'] == 'Select the meeting screenshot'
    context = client.get(f'/api/agent/runs/{run_id}', headers=agent_api[2]).get_json()
    assert context['restored'] and context['query'] == data['origin_query']
    assert context['answer'] == 'Fixture answer with evidence' and context['state'] == 'completed'
    assert not service.runs
    assert client.get(f'/api/agent/runs/{run_id}', headers=agent_api[3]).status_code == 403


def test_discard_removes_only_the_proposal(agent_api):
    client, _, control, agent, insert, root = agent_api
    stamp = 1_793_000_000_000_000; insert(stamp)
    selection, _ = completed_proposal(agent_api, stamp)
    endpoint = '/api/agent/selections/' + selection['selection_id']
    assert client.delete(endpoint, headers=agent).status_code == 403
    assert client.post('/api/agent/tools', headers=agent, json={'tool': 'discard_selection', 'arguments': {'selection_id': selection['selection_id']}}).status_code == 400
    assert client.delete(endpoint, headers=control).status_code == 200
    assert not (root / 'agent/selections' / (selection['selection_id'] + '.json')).exists()
    assert (root / 'screenshots' / f'{stamp}.webp').exists()
    assert tool(agent_api, 'archive_status')['frames'] == 1


def test_restored_context_survives_unrelated_deletion_but_purges_with_its_sources(agent_api):
    first = 1_793_000_000_000_000; other = first + 10_000_000
    agent_api[4](first); agent_api[4](other)
    _, run_id = completed_proposal(agent_api, first)
    client, _ = restart_api(agent_api)
    database.delete_entries([other])
    assert client.get(f'/api/agent/runs/{run_id}', headers=agent_api[2]).status_code == 200
    assert (agent_api[5] / 'agent/traces' / (run_id + '.jsonl')).exists()
    database.delete_entries([first])
    assert client.get(f'/api/agent/runs/{run_id}', headers=agent_api[2]).status_code == 400
    assert not (agent_api[5] / 'agent/contexts' / (run_id + '.json')).exists()
    assert not (agent_api[5] / 'agent/traces' / (run_id + '.jsonl')).exists()


def test_interrupted_context_is_restored_as_interrupted_and_legacy_context_is_explicit(agent_api):
    stamp = 1_793_000_000_000_000; agent_api[4](stamp)
    selection, run_id = completed_proposal(agent_api, stamp)
    run = agent_api[1].runs[run_id]; run['state'] = 'running'
    agent_api[1].trace(run, {'type': 'tool_result', 'tool': 'fixture', 'frame_ids': []})
    client, service = restart_api(agent_api)
    context = client.get(f'/api/agent/runs/{run_id}', headers=agent_api[2]).get_json()
    assert context['state'] == 'interrupted' and 'not been resumed' in context['error']
    assert not service.runs
    path = agent_api[5] / 'agent/selections' / (selection['selection_id'] + '.json')
    legacy = json.loads(path.read_text()); legacy.pop('run_id'); path.write_text(json.dumps(legacy))
    result = client.get('/api/agent/selections', headers=agent_api[2]).get_json()['selections'][0]
    assert not result['context_available'] and result['origin_query'] is None
    assert result['count'] == 1


def test_another_request_cannot_reassign_or_append_to_a_proposal(agent_api):
    client, service, _, headers, insert, _ = agent_api
    first = 1_793_000_000_000_000; insert(first); insert(first + 1)
    selection = tool(agent_api, 'propose_deletion', frame_ids=[str(first)])
    args = {'selection_id': selection['selection_id'], 'frame_ids': [str(first + 1)]}
    other = headers | {'X-OpenReLife-Client': 'another-request'}
    assert client.post('/api/agent/tools', headers=other, json={'tool': 'propose_deletion', 'arguments': args}).status_code == 400
    assert client.post('/api/agent/tools', headers=headers, json={'tool': 'propose_deletion', 'arguments': args | {'_run_id': 'forged'}}).status_code == 400
    assert service.archive.selection(selection['selection_id'])['count'] == 1


def test_contexts_are_private_redacted_and_conservatively_invalidate_incomplete_dependencies(agent_api):
    stamp = 1_793_000_000_000_000; agent_api[4](stamp)
    _, run_id = completed_proposal(agent_api, stamp)
    service = agent_api[1]; run = service.runs[run_id]
    run.update(query='Question ' + service.control_token, answer='Bearer ' + service.read_token)
    run['seen'].update(str(stamp + index) for index in range(10001))
    service.trace(run, {'type': 'run_finished', 'state': 'completed'})
    path = agent_api[5] / 'agent/contexts' / (run_id + '.json')
    encoded = path.read_text()
    assert service.control_token not in encoded and service.read_token not in encoded
    if os.name == 'posix':
        assert path.stat().st_mode & 0o777 == 0o600
    saved = json.loads(encoded)
    assert len(saved['seen']) == 10000 and not saved['dependencies_complete']
    _, restarted = restart_api(agent_api)
    restarted.invalidate([])
    assert path.exists()
    restarted.invalidate([stamp - 1])
    assert not path.exists()


def test_saved_context_count_age_and_unknown_cache_cleanup_are_bounded(agent_api):
    client, _, control, headers, insert, root = agent_api
    stamp = 1_793_000_000_000_000; insert(stamp)
    for index in range(31):
        result = client.post('/api/agent/tools', headers=headers | {'X-OpenReLife-Client': f'context-{index}'},
            json={'tool': 'propose_deletion', 'arguments': {'frame_ids': [str(stamp)]}})
        assert result.status_code == 200
    folder = root / 'agent/contexts'
    assert len(list(folder.glob('*.json'))) == 30
    expired = next(folder.glob('*.json')); old = time.time() - 31 * 86400
    os.utime(expired, (old, old))
    unknown = folder / ('a' * 32 + '.json'); unknown.write_text('{broken private context')
    restarted_client, _ = restart_api(agent_api)
    assert not expired.exists()
    database.delete_entries([stamp])
    assert not unknown.exists()
    assert restarted_client.get('/api/agent/selections', headers=control).status_code == 200


def test_unsupported_runner_rejected_before_creating_a_run(agent_api, monkeypatch):
    from types import SimpleNamespace
    from openrelife import agent
    client, service, control = agent_api[:3]
    monkeypatch.setattr(agent, 'sys', SimpleNamespace(platform='win32', executable='python.exe'))
    result = client.post('/api/agent/runs', json={'query': 'Synthetic query'}, headers=control)
    assert result.status_code == 403
    assert 'MCP' in result.get_json()['error']
    assert not service.runs and not service.tokens
    assert client.get('/api/agent/settings', headers=control).status_code == 200


def test_timeline_explains_runner_availability(monkeypatch):
    from openrelife import app as desktop
    monkeypatch.setattr(desktop, 'get_timestamps', lambda: [])
    monkeypatch.setattr(desktop, 'get_entries_metadata', lambda: [])
    client = desktop.app.test_client()
    monkeypatch.setattr(desktop.agent_service, 'runner_unavailable_reason', lambda: 'MCP only')
    html = client.get('/').get_data(as_text=True)
    assert 'role="note">MCP only' in html and 'id="agentStart" disabled' in html
    monkeypatch.setattr(desktop.agent_service, 'runner_unavailable_reason', lambda: None)
    assert 'id="agentStart">Ask' in client.get('/').get_data(as_text=True)


def test_external_cancellation_is_scoped_recorded_and_persisted(agent_api):
    client, _, control, agent, insert, _ = agent_api
    stamp = 1_793_000_000_000_000
    insert(stamp)
    proposal = tool(agent_api, 'propose_deletion', frame_ids=[str(stamp)], reason='Review this frame')
    run_id = proposal['run_id']
    route = f'/api/agent/runs/{run_id}'
    assert client.delete(route, headers=agent).status_code == 403
    assert tool(agent_api, 'archive_status')['frames'] == 1

    cancelled = client.delete(route, headers=control).get_json()
    assert cancelled['state'] == 'cancelled'
    assert cancelled['finished_at'] >= cancelled['started_at']
    assert client.delete(route, headers=control).get_json()['finished_at'] == cancelled['finished_at']
    assert [event['type'] for event in cancelled['events']].count('run_finished') == 1
    request = {'tool': 'archive_status'}
    assert client.post('/api/agent/tools', headers=agent, json=request).status_code == 403
    other = agent | {'X-OpenReLife-Client': 'separate-client'}
    assert client.post('/api/agent/tools', headers=other, json=request).get_json()['frames'] == 1

    restarted, _ = restart_api(agent_api)
    restored = restarted.get(route, headers=control).get_json()
    assert restored['restored'] and restored['state'] == 'cancelled'
    assert restored['finished_at'] == cancelled['finished_at']
    assert restored['selections'] == [proposal['selection_id']]


def test_trace_and_context_preserve_unicode_on_legacy_windows_locales(agent_api, monkeypatch):
    _, _, control, _, insert, root = agent_api
    stamp = 1_793_000_000_000_000
    insert(stamp)
    # Exercise the Windows text default even on agents that run in UTF-8 mode.
    original = Path.open

    def legacy_open(path, mode='r', buffering=-1, encoding=None, **kwargs):
        if 'b' not in mode and encoding in (None, 'locale'):
            encoding = 'cp1252'
        return original(path, mode, buffering, encoding, **kwargs)

    monkeypatch.setattr(Path, 'open', legacy_open)
    reason = 'Revisione città 日本語'
    selection = tool(agent_api, 'propose_deletion', frame_ids=[str(stamp)], reason=reason)
    run_id = selection['run_id']
    trace = (root / 'agent/traces' / f'{run_id}.jsonl').read_text(encoding='utf-8')
    assert reason in trace
    restarted, _ = restart_api(agent_api)
    restored = restarted.get(f'/api/agent/runs/{run_id}', headers=control).get_json()
    assert any(e.get('arguments', {}).get('reason') == reason for e in restored['events'])


def test_external_stdio_cancel_and_client_timeout_are_independent(agent_api):
    """Use the advertised command from outside the archive, including its Windows launcher."""
    import asyncio
    import sys
    import threading

    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    from werkzeug.serving import make_server

    client, service, control, _, insert, root = agent_api
    insert(1_793_000_000_000_000)
    if sys.platform == 'win32':
        import psutil

    command = client.get('/api/agent/settings', headers=control).get_json()['mcp_command']
    params = StdioServerParameters(command=command[0], args=command[1:], cwd=root.parent)
    bridges = []

    async def exercise(deadline):
        async with stdio_client(params) as first, ClientSession(*first) as session:
            await session.initialize()
            status = await session.call_tool('archive_status', {})
            run_id = status.structuredContent['run_id']
            async with stdio_client(params) as second, ClientSession(*second) as other:
                await other.initialize()
                if sys.platform == 'win32':
                    bridges.extend(p for p in psutil.Process().children(recursive=True)
                                   if command[3] in p.cmdline())
                    assert len(bridges) >= 2
                stopped = client.delete(f'/api/agent/runs/{run_id}', headers=control)
                assert stopped.get_json()['state'] == 'cancelled'
                assert (await session.call_tool('archive_status', {})).isError
                result = await other.call_tool('archive_status', {})
                assert result.structuredContent['frames'] == 1
                assert result.structuredContent['run_id'] != run_id
                # Expire the client while its stdio connections are still live.
                deadline.reschedule(asyncio.get_running_loop().time())
                await asyncio.Event().wait()

    async def check():
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(None) as deadline:
                await exercise(deadline)
        assert deadline.expired()

    with make_server('127.0.0.1', 0, client.application) as server:
        service.publish_connection(server.server_port)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            asyncio.run(asyncio.wait_for(check(), timeout=120))
            if sys.platform == 'win32':
                _, survivors = psutil.wait_procs(bridges, timeout=10)
                assert not survivors
            assert client.get('/api/agent/settings', headers=control).status_code == 200
        finally:
            server.shutdown()
            thread.join(timeout=5)


def test_cancel_during_read_withholds_the_pending_result(agent_api, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    client, service, control, agent, insert, _ = agent_api
    insert(1_793_000_000_000_000)
    run_id = tool(agent_api, 'archive_status')['run_id']
    route = f'/api/agent/runs/{run_id}'
    ready, release = Event(), Event()
    find = service.archive.find_frames

    def slow_read(**filters):
        result = find(**filters)
        ready.set()
        assert release.wait(10)
        return result

    monkeypatch.setattr(service.archive, 'find_frames', slow_read)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(client.application.test_client().post, '/api/agent/tools', headers=agent,
                              json={'tool': 'find_frames', 'arguments': {'limit': 1}})
        try:
            assert ready.wait(10)
            assert client.delete(route, headers=control).status_code == 200
        finally:
            release.set()
        response = pending.result(timeout=10)
    assert response.status_code == 403
    assert 'frames' not in response.get_json()
    summary = client.get(route, headers=control).get_json()
    assert summary['events'][-1]['type'] == 'run_finished'
    assert summary['evidence_frame_ids'] == []


@pytest.mark.skipif(os.name != 'nt', reason='Native Windows AppContainer and Job Object')
def test_windows_configured_runner_boundary(agent_api, monkeypatch, tmp_path_factory):
    """Qualify the gated implementation through settings, run and cancel HTTP routes."""
    import shutil
    import subprocess
    import sys
    import threading
    import zipfile

    import psutil
    from werkzeug.serving import make_server

    client, service, control, _, insert, root = agent_api
    insert(1_793_000_000_000_000)
    image = root / 'screenshots' / '1793000000000000.webp'
    original = image.read_bytes()
    (root / 'canary.txt').write_text('unchanged')
    (root / 'ai_config.json').write_text('{}')
    monkeypatch.setenv('OPENRELIFE_TEST_SECRET', 'synthetic-private-value')
    # Only the disposable interpreter and fixture get package read/execute
    # access. Never change permissions on the installed runtime or archive.
    runtime = tmp_path_factory.mktemp('Test CLI à')
    base = Path(sys.base_prefix)
    python = f'python{sys.version_info.major}{sys.version_info.minor}'
    for name in ('python.exe', python + '.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'):
        if (base / name).exists():
            shutil.copyfile(base / name, runtime / name)
    with zipfile.ZipFile(runtime / (python + '.zip'), 'w') as archive:
        for directory in ('', 'encodings', 'collections', 'json', 're', 'urllib'):
            for path in (base / 'Lib' / directory).glob('*.py'):
                archive.write(path, path.relative_to(base / 'Lib'))
    (runtime / (python + '._pth')).write_text(python + '.zip\n')
    script = runtime / 'probe.py'
    shutil.copyfile(Path(__file__).parent / 'fixtures' / 'windows_agent.py', script)
    subprocess.run(['icacls', str(runtime), '/grant', '*S-1-15-2-1:(OI)(CI)RX', '/T'],
                   check=True, stdout=subprocess.DEVNULL)
    command = subprocess.list2cmdline([str(runtime / 'python.exe'), '-I', '-S', str(script), str(root)])

    server = make_server('127.0.0.1', 0, client.application, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    service.publish_connection(server.server_port)
    thread.start()
    # Test-only admission for this synthetic app instance. No product switch.
    assert service.runner_unavailable_reason()
    monkeypatch.setattr(service, 'runner_unavailable_reason', lambda: None)
    try:
        for query, expected in [('mcp', 'completed'), ('cancel', 'cancelled'),
                                ('timeout', 'timed_out'), ('exit', 'completed')]:
            settings = {'command': command, 'preset': 'custom', 'timeout_seconds': 90 if query == 'mcp' else 10}
            result = client.post('/api/agent/settings', headers=control, json=settings)
            assert result.status_code == 200 and result.get_json()['command'] == command
            started = client.post('/api/agent/runs', headers=control, json={'query': query})
            assert started.status_code == 200, started.get_json()
            run_id = started.get_json()['run_id']
            url = '/api/agent/runs/' + run_id
            trace = root / 'agent' / 'traces' / (run_id + '.jsonl')
            child = None
            started_at = time.monotonic()
            deadline = time.monotonic() + 120
            try:
                while time.monotonic() < deadline:
                    run = client.get(url, headers=control).get_json()
                    if run['state'] not in ('running', 'starting'):
                        break
                    if not child and run['answer'].startswith('child '):
                        child = psutil.Process(int(run['answer'].split()[1]))
                        assert child.is_running()
                        if query == 'cancel':
                            duplicate = client.post('/api/agent/runs', headers=control, json={'query': 'second'})
                            assert duplicate.status_code == 400
                            assert client.delete(url, headers=control).status_code == 200
                    time.sleep(.05)
                assert run['state'] == expected, (run['error'], trace.read_text(encoding='utf-8')[-1800:])
                if query == 'mcp':
                    assert run['answer'] == 'frame 1793000000000000'
                    assert run['evidence_frame_ids'] == ['1793000000000000']
                    assert run['tool_calls'] == 1
                else:
                    assert child and not psutil.wait_procs([child], timeout=5)[1]
                if query == 'timeout':
                    assert time.monotonic() - started_at >= settings['timeout_seconds']
                started_event = next(e for e in run['events'] if e['type'] == 'process_started')
                assert started_event['isolation'] == 'AppContainer'
                assert not psutil.pid_exists(started_event['pid'])
                assert not psutil.pid_exists(started_event['bridge_pid'])
                assert image.read_bytes() == original
                assert (root / 'canary.txt').read_text() == 'unchanged'
                assert not (root / 'unexpected.txt').exists()
                events = trace.read_text(encoding='utf-8')
                assert not any(secret in events for secret in (service.read_token, service.control_token,
                                                               'synthetic-private-value'))
            finally:
                client.delete(url, headers=control)
        # Reject scripts before starting a process. No shell fallback.
        unsafe = subprocess.list2cmdline([str(script)])
        result = client.post('/api/agent/settings', headers=control,
                             json={'command': unsafe, 'preset': 'custom', 'timeout_seconds': 10})
        assert result.status_code == 200
        failed = client.post('/api/agent/runs', headers=control, json={'query': 'invalid command'}).get_json()
        deadline = time.monotonic() + 10
        while failed['state'] == 'starting' and time.monotonic() < deadline:
            time.sleep(.05)
            failed = client.get('/api/agent/runs/' + failed['run_id'], headers=control).get_json()
        assert failed['state'] == 'failed'
        assert not any(e['type'] == 'process_started' for e in failed['events'])
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
