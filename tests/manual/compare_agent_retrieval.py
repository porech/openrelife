"""Compare grouped retrieval and search modes on synthetic screenshots only.

Run with --providers custom codex claude to include authenticated CLI providers.
All traces, failures and synthetic screenshots remain in ignored local logs.
"""
import argparse
import asyncio
import base64
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.request

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from PIL import Image, ImageDraw

PROJECT = Path(__file__).resolve().parents[2]


async def fixture_agent():
    """Exercise the normal configured command and stdio MCP without a model."""
    prompt = sys.stdin.read()
    scope = dict(zip(('since', 'until'), re.findall(r'\b\d{16}\b', prompt.split('Question: ')[-1])))
    assert set(scope) == {'since', 'until'}
    config = json.loads(Path(os.environ['OPENRELIFE_MCP_CONFIG']).read_text())
    server = StdioServerParameters(**config['mcpServers']['openrelife'])
    async with stdio_client(server) as streams:
        async with ClientSession(*streams) as client:
            await client.initialize()
            if 'Extended search.' in prompt:
                assert 'Fixture reference' in prompt and '"image_ids": ["' in prompt
                filters = {'ocr_state': 'pending'}
            else:
                assert 'Quick search.' in prompt
                filters = {'apps': ['Telegram']}
            result = await client.call_tool('search_moments', scope | filters)
            identifier = result.structuredContent['frames'][0]['frame_id']
            image = await client.call_tool('view_frame', {'frame_id': identifier, 'max_dimension': 720})
            assert not image.isError and image.content[0].type == 'image'
            print(json.dumps({'answer': f'[Fixture reference](openrelife://frame/{identifier})'}))


def add_shapes(archive, start):
    times = [start + index * 10_000_000 for index in range(3)]
    with sqlite3.connect(archive / 'recall.db') as conn:
        for index, stamp in enumerate(times):
            image = Image.new('RGB', (800, 600), '#1347a0')
            draw = ImageDraw.Draw(image)
            shape = draw.rectangle if index == 0 else draw.ellipse
            shape((210, 110, 590, 490), fill='#ffdf35' if index != 2 else '#ee3322')
            image.save(archive / 'screenshots' / f'{stamp}.webp')
            conn.execute('INSERT INTO entries(app,title,text,timestamp,embedding) VALUES(?,?,?,?,?)',
                         ('Sketch', 'Canvas', '', stamp, bytes(384 * 4)))
    return times


def prepare(output):
    subprocess.run([sys.executable, str(PROJECT / 'tests/manual/check_agents_public.py'),
                    '--prepare-only', '--output', str(output)], check=True)
    ids = json.loads((output / 'fixture-manifest.json').read_text())['identifiers']
    # Keep this window well before the randomly timed inventory distractors.
    # Otherwise an intervening capture must correctly split the repeated group.
    base = int(ids['meeting_first']) - 90 * 86_400_000_000
    archive = output / 'archive'
    images = archive / 'screenshots'
    # Repeat documentation with minor whitespace drift. Two captures with
    # missing OCR and generic titles force visual inspection in the wide pass.
    samples = ['telegram_native', 'telegram_web'] + ['telegram_docs'] * 20 + ['telegram_injection', 'telegram_docs']
    expected = []
    with sqlite3.connect(archive / 'recall.db') as conn:
        for index, key in enumerate(samples):
            stamp = base + (index * 5 + (480 if index >= 22 else 0)) * 1_000_000
            app, title, text = conn.execute('SELECT app,title,text FROM entries WHERE timestamp=?',
                                            (ids[key],)).fetchone()
            if index >= 22:
                title, text = 'Browser', None if index == 22 else ''
            elif index % 2:
                text = '  ' + text
            conn.execute('INSERT INTO entries(app,title,text,timestamp,embedding) VALUES(?,?,?,?,?)',
                         (app, title, text, stamp, bytes(384 * 4)))
            shutil.copyfile(images / (ids[key] + '.webp'), images / f'{stamp}.webp')
            if key != 'telegram_docs':
                expected.append(str(stamp))
    scope = {'since': str(base), 'until': str(stamp), 'apps': ['Google Chrome', 'Telegram']}
    return scope, expected


async def compare_mcp(archive, output, scope):
    server = StdioServerParameters(command=sys.executable, cwd=PROJECT,
        args=['-B', '-m', 'openrelife.mcp_server', '--connection', str(archive / 'agent-connection.json')])
    rows = {}
    async with stdio_client(server, errlog=(output / 'mcp.stderr').open('w')) as streams:
        async with ClientSession(*streams) as client:
            await client.initialize()
            for name in ('find_frames', 'search_moments'):
                start = time.monotonic()
                result = await client.call_tool(name, scope | {'terms_any': ['Telegram']})
                elapsed = time.monotonic() - start
                assert not result.isError
                frames = result.structuredContent['frames']
                if name == 'search_moments':
                    copies = result.structuredContent['identical_images']
                    assert len(copies) == 1 and len(copies[0]) == 20
                ids = sorted(stamp for frame in frames for stamp in frame.get('frame_ids', [frame['frame_id']]))
                rows[name] = {'ids': ids, 'representatives': len(frames), 'elapsed_ms': round(elapsed * 1000, 1),
                              'bytes': len(result.model_dump_json(exclude_none=True).encode())}
            assert rows['find_frames']['ids'] == rows['search_moments']['ids']
            assert len(rows['find_frames']['ids']) == 22
            assert rows['search_moments']['representatives'] == 3
            assert rows['search_moments']['bytes'] < rows['find_frames']['bytes']
            # Keep one returned image for each distinct synthetic file for visual review.
            page = await client.call_tool('search_moments', scope)
            assert page.structuredContent['page_ocr_counts'] == {'pending': 1, 'empty': 1, 'ready': 22}
            assert len(page.structuredContent['identical_images'][0]) == 21
            omitted = {stamp for group in page.structuredContent['identical_images'] for stamp in group[1:]}
            for frame in page.structuredContent['frames']:
                stamp = frame['frame_id']
                if stamp not in omitted:
                    result = await client.call_tool('view_frame', {'frame_id': stamp, 'max_dimension': 720})
                    assert not result.isError and result.content[0].type == 'image'
                    (output / (stamp + '.jpg')).write_bytes(base64.b64decode(result.content[0].data))
    return rows


def compare_provider(api, archive, provider, query, expected, report):
    settings = api('/api/agent/settings')
    command = settings['presets'][provider] if provider != 'custom' else shlex.join(
        [sys.executable, str(Path(__file__).resolve()), '--fixture-agent'])
    api('/api/agent/settings', {'command': command, 'preset': provider, 'timeout_seconds': 180})
    previous = None
    for mode in ('quick', 'extended'):
        started = time.monotonic()
        payload = {'query': query, 'mode': mode}
        if previous:
            payload['source_run_id'] = previous['run_id']
        run = api('/api/agent/runs', payload)
        info = report[mode] = {'run_id': run['run_id']}
        path = '/api/agent/runs/' + run['run_id']
        while True:
            run = api(path)
            elapsed = time.monotonic() - started
            if 'openrelife://frame/' in (run.get('answer') or ''):
                info.setdefault('first_citation_ms', round(1000 * elapsed))
            if run['state'] not in ('queued', 'starting', 'running'):
                break
            if elapsed > 210:
                api(path, method='DELETE')
                raise TimeoutError('Comparison exceeded the observation deadline')
            time.sleep(.25)
        trace = archive / 'agent/traces' / (run['run_id'] + '.jsonl')
        events = [json.loads(line) for line in trace.read_text().splitlines()]
        results = [event for event in events if event['type'] == 'tool_result']
        reads = [item['frame_ids'][0] for item in results if item['tool'] == 'view_frame']
        citations = set(re.findall(r'openrelife://frame/(\d+)', run.get('answer') or ''))
        info.update(state=run['state'], elapsed_ms=round(elapsed * 1000),
                    tool_calls=run['tool_calls'], tool_bytes=run['returned_bytes'],
                    local_tool_ms_sum=sum(event['elapsed_ms'] for event in results),
                    image_reads=reads, duplicate_reads=len(reads) - len(set(reads)),
                    prior_reads_repeated=sorted(set(reads) & set((previous or {}).get('image_frame_ids', []))),
                    coverage=run['coverage'], cited_ids=sorted(citations))
        if provider != 'custom' and run['state'] == 'completed':
            info.update(missed=sorted(set(expected) - citations), extra_citations=sorted(citations - set(expected)),
                        citation_recall=len(citations & set(expected)) / len(expected))
        print(provider, mode, json.dumps(info), flush=True)
        if run['state'] != 'completed':
            raise RuntimeError(f"{provider} {mode} ended in {run['state']}. Inspect the private run trace.")
        assert run['mode'] == mode
        if provider == 'custom':
            assert len(reads) == 1 and set(reads) == citations and not info['prior_reads_repeated']
            assert run['coverage']['reused_images'] == (1 if previous else 0)
        previous = run


def main(providers, visual):
    output = PROJECT / 'logs' / ('retrieval-' + datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S'))
    scope, expected = prepare(output)
    archive = output / 'archive'
    shapes = add_shapes(archive, int(scope['until']) + 1_000_000_000) if visual else []
    port = json.loads((archive / 'settings.json').read_text())['server_port']
    token = secrets.token_urlsafe(32)
    query = (f"Between {scope['since']} and {scope['until']} inclusive (epoch microseconds), "
             "which Telegram chat screenshots were visible in Telegram or Google Chrome? "
             "Include browser chats, exclude documentation. Cite each positive match once and "
             "no other frames. Briefly mention uncertainty. Do not select or delete anything.")
    report = {'query': query, 'scope': scope, 'expected': expected, 'providers': {}}
    if shapes:
        shape_query = (f'Between {shapes[0]} and {shapes[-1]} inclusive (epoch microseconds) in Sketch, '
                       'find the single frame with a yellow circle on blue. Cite only the match.')
        report['visual'] = {'query': shape_query, 'expected': [str(shapes[1])]}
    print(output, flush=True)

    def api(path, payload=None, method=None):
        request = urllib.request.Request(f'http://127.0.0.1:{port}' + path,
            data=json.dumps(payload).encode() if payload is not None else None, method=method,
            headers={'X-OpenReLife-Control': token, 'Content-Type': 'application/json'})
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)

    command = [sys.executable, '-m', 'openrelife.app', '--storage-path', str(archive), '--no-capture']
    with (output / 'backend.log').open('w') as log:
        process = subprocess.Popen(command, cwd=PROJECT, stdout=log, stderr=subprocess.STDOUT,
                                   env=dict(os.environ, OPENRELIFE_CONTROL_TOKEN=token, PYTHONUNBUFFERED='1'))
        try:
            for _ in range(90):
                if process.poll() is not None:
                    raise RuntimeError('Synthetic backend exited')
                try:
                    api('/api/agent/settings')
                    break
                except OSError:
                    time.sleep(1)
            else:
                raise TimeoutError('Synthetic backend was not ready')
            report['mcp'] = asyncio.run(compare_mcp(archive, output, scope))
            for provider in providers:
                sample = report['providers'][provider] = {}
                try:
                    compare_provider(api, archive, provider, query, expected, sample)
                    if shapes and provider != 'custom':
                        sample['visual'] = {}
                        compare_provider(api, archive, provider, shape_query, [str(shapes[1])], sample['visual'])
                except Exception as error:
                    sample['error'] = repr(error)
                    print(provider, repr(error), flush=True)
                (output / 'report.json').write_text(json.dumps(report, indent=2))
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            (output / 'report.json').write_text(json.dumps(report, indent=2))
    if any('error' in sample for sample in report['providers'].values()):
        raise SystemExit(1)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--providers', nargs='*', choices=['custom', 'codex', 'claude'], default=['custom'])
    parser.add_argument('--visual', action='store_true', help='Also compare text-free shape queries on model presets')
    parser.add_argument('--fixture-agent', action='store_true', help=argparse.SUPPRESS)
    options = parser.parse_args()
    if options.fixture_agent:
        asyncio.run(fixture_agent())
    else:
        main(options.providers, options.visual)
