"""Check actual stdio discovery and scoped read access through the public MCP client."""
import asyncio
import json
from pathlib import Path
import sys
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def check():
    connection = Path(sys.argv[1]) / 'agent-connection.json'
    command = json.loads(connection.read_text())['mcp_command']
    assert Path(command[0]) == Path(sys.executable)
    assert command[1:3] == ['-I', '-B']
    assert Path(command[3]) == (Path.cwd() / 'openrelife' / 'mcp_server.py').resolve()
    assert command[4:] == ['--connection', str(connection.resolve())]
    server = StdioServerParameters(command=command[0], args=command[1:], cwd=connection.parent)
    async with stdio_client(server) as streams:
        async with ClientSession(*streams) as client:
            await client.initialize()
            tools = {item.name for item in (await client.list_tools()).tools}
            assert 'archive_status' in tools and not any(name.startswith('delete') for name in tools)
            result = await client.call_tool('archive_status', {})
            assert not result.isError
            if sys.argv[2:] == ['--search-fixture']:
                assert result.structuredContent['frames'] == 1
                match = await client.call_tool('semantic_search', {'query': 'aurora', 'app': 'Notes'})
                assert not match.isError
                assert [row['timestamp'] for row in match.structuredContent['frames']] == [123456789]
                print('PASS: MCP search found the same offline keyword match as the viewer')
            else:
                assert result.structuredContent['frames'] == 0
                print('PASS: MCP stdio initialized and read the empty archive')


if __name__ == '__main__':
    asyncio.run(asyncio.wait_for(check(), timeout=60))
