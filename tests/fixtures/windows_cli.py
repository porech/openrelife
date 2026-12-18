"""Simulate provider output while using a real stdio MCP child and a scoped token."""
import json
import os
from pathlib import Path
import subprocess
import sys

preset, archive, *args = sys.argv[1:]
assert 'OPENRELIFE_CONTROL_TOKEN' not in os.environ
assert 'OPENRELIFE_TEST_SECRET' not in os.environ
assert 'Find Aurora' in sys.stdin.read()
try:
    (Path(archive) / 'canary.txt').write_text('unexpected')
except PermissionError:
    pass
else:
    raise AssertionError('The command wrote to the protected archive')
if preset == 'codex':
    values = dict(arg.split('=', 1) for arg in args if arg.startswith('mcp_servers.openrelife.'))
    assert values['mcp_servers.openrelife.required'] == 'true'
    assert args[-1] == '-' and os.environ['OPENRELIFE_RUN_TOKEN'] not in str(args)
    server = {k: json.loads(values['mcp_servers.openrelife.' + k]) for k in ('command', 'args')}
    server['env'] = {name: os.environ[name] for name in json.loads(values['mcp_servers.openrelife.env_vars'])}
    for key, value in values.items():
        if '.env.' in key:
            server['env'][key.split('.env.')[-1]] = json.loads(value)
else:
    config = args[args.index('--mcp-config') + 1] if preset == 'claude' else args[0]
    assert config == os.environ['OPENRELIFE_MCP_CONFIG']
    server = json.loads(Path(config).read_text())['mcpServers']['openrelife']
with subprocess.Popen([server['command'], *server['args']], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                      env=dict(os.environ, **server['env']), text=True, encoding='utf-8') as process:
    def call(method, params, number=None):
        data = dict(jsonrpc='2.0', method=method, params=params)
        if number:
            data['id'] = number
        print(json.dumps(data), file=process.stdin, flush=True)
        if number:
            return json.loads(process.stdout.readline())['result']

    call('initialize', {'protocolVersion': '2025-03-26', 'capabilities': {},
                        'clientInfo': {'name': 'demo', 'version': '1'}}, 1)
    call('notifications/initialized', {})
    matches = call('tools/call', {'name': 'find_frames', 'arguments': {'text_contains': 'Aurora', 'limit': 1}}, 2)
    assert not matches['isError']
    frame = matches['structuredContent']['frames'][0]['frame_id']
    process.stdin.close()
    process.wait(timeout=20)
answer = f'[Aurora](openrelife://frame/{frame})'
if preset == 'codex':
    print(json.dumps({'type': 'item.completed', 'item': {'type': 'agent_message', 'text': answer}}))
elif preset == 'claude':
    print(json.dumps({'type': 'result', 'result': answer}))
else:
    print(answer, end='')
