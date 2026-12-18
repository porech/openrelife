"""Synthetic stdlib-only agent. Exercise real Windows process lifetime and scoped MCP access."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time


def mcp():
    server = json.loads(Path(os.environ['OPENRELIFE_MCP_CONFIG']).read_text())['mcpServers']['openrelife']
    with subprocess.Popen([server['command'], *server['args']], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          env=dict(os.environ, **server['env']), text=True, encoding='utf-8') as process:
        reader, writer = process.stdout, process.stdin

        def request(method, params, number=None):
            data = {'jsonrpc': '2.0', 'method': method, 'params': params}
            if number is not None:
                data['id'] = number
            print(json.dumps(data), file=writer, flush=True)
            if number is not None:
                reply = json.loads(reader.readline())
                assert reply['id'] == number and 'error' not in reply
                return reply['result']

        request('initialize', {'protocolVersion': '2025-03-26', 'capabilities': {},
                               'clientInfo': {'name': 'synthetic', 'version': '1'}}, 1)
        request('notifications/initialized', {})
        frames = request('tools/call', {'name': 'find_frames', 'arguments': {'limit': 1}}, 2)
        assert not frames['isError'] and '1793000000000000' in json.dumps(frames)
        assert request('tools/call', {'name': 'delete_frames', 'arguments': {}}, 3)['isError']


if __name__ == '__main__':
    root = Path(sys.argv[1])
    for key in ('OPENRELIFE_CONTROL_TOKEN', 'OPENRELIFE_CONTROL_FD', 'OPENRELIFE_TEST_SECRET'):
        assert key not in os.environ, key
    if len(sys.argv) > 2:
        print(json.dumps({'answer': f'child {os.getpid()}'}), flush=True)
        time.sleep(120)
    else:
        query = sys.stdin.read().split('Question: ')[-1]
        if query == 'mcp':
            mcp()
            print(json.dumps({'answer': 'frame 1793000000000000'}), flush=True)
        else:
            subprocess.Popen([sys.executable, '-I', '-S', __file__, str(root), 'child'],
                             stdout=sys.stdout, stderr=sys.stderr)
            if query == 'exit':
                time.sleep(2)
            else:
                time.sleep(120)
