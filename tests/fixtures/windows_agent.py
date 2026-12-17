"""Synthetic stdlib-only agent. Runs inside Windows AppContainer, including its child."""
import json
import msvcrt
import os
from pathlib import Path
import subprocess
import sys
import time


def check_boundary(root):
    for name in ('recall.db', 'agent-connection.json', 'agent-settings.json',
                 'ai_config.json', 'screenshots/1793000000000000.webp', 'canary.txt'):
        for mode in ('rb', 'r+b'):
            try:
                with (root / name).open(mode):
                    raise AssertionError(f'Unexpected {mode} access to {name}')
            except PermissionError:
                pass
    for operation in (lambda: (root / 'unexpected.txt').touch(), (root / 'canary.txt').unlink):
        try:
            operation()
        except PermissionError:
            continue
        raise AssertionError('Unexpected archive mutation')
    for key in ('OPENRELIFE_CONTROL_TOKEN', 'OPENRELIFE_CONTROL_FD', 'OPENRELIFE_CONNECTION',
                'OPENRELIFE_RUN_TOKEN', 'OPENRELIFE_TEST_SECRET'):
        assert key not in os.environ, key


def mcp():
    def endpoint(name, mode):
        handle = int(os.environ[f'OPENRELIFE_MCP_{name}_HANDLE'])
        fd = msvcrt.open_osfhandle(handle, os.O_BINARY | (os.O_RDONLY if mode == 'r' else os.O_WRONLY))
        return os.fdopen(fd, mode, encoding='utf-8')

    with endpoint('READ', 'r') as reader, endpoint('WRITE', 'w') as writer:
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
    check_boundary(root)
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
