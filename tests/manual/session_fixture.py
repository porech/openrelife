"""Deterministic custom CLI for the isolated Electron session test."""
import asyncio
import json
import os
from pathlib import Path
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main():
    prompt = sys.stdin.read()
    assert 'Project Lantern' in prompt
    config = json.loads(Path(os.environ['OPENRELIFE_MCP_CONFIG']).read_text())
    server = config['mcpServers']['openrelife']
    params = StdioServerParameters(command=server['command'], args=server['args'], env=server['env'])
    extended = 'Extended search.' in prompt
    async with stdio_client(params) as streams:
        async with ClientSession(*streams) as client:
            await client.initialize()

            async def tool(name, **args):
                result = await client.call_tool(name, args)
                assert not result.isError, name
                return result

            await tool('set_session_title', title='Lantern review' if extended else 'Project Lantern')
            found = await tool('search_moments', title_contains='Project Lantern', limit=8)
            frames = sorted(found.structuredContent['frames'], key=lambda row: row['frame_id'])
            assert len(frames) == 4
            before, first, middle, after = [row['frame_id'] for row in frames]
            if 'Investigate Project Lantern in place' in prompt:
                assert not extended
                await asyncio.sleep(3)  # Allow the viewer to request more checks mid-search.
                adjacent = await tool('neighboring_frames', frame_id=first, before=1, after=1)
                update = adjacent.structuredContent['search_update']
                assert update['mode'] == 'extended' and 'Extended search.' in update['instructions']
                image = await tool('view_frame', frame_id=first, max_dimension=1200)
                assert [part.type for part in image.content] == ['image']
                print(f'[Verified capture](openrelife://frame/{first}) shows call controls.')
                return
            chosen = [middle, after] if extended else [before, first]
            for stamp in chosen:
                image = await tool('view_frame', frame_id=stamp, max_dimension=720)
                assert any(part.type == 'image' for part in image.content)
            if not extended and 'Only show the first observation' not in prompt:
                for proposal in [
                    {'action': 'copy', 'target': 'text', 'text': 'Project Lantern · 15 seconds'},
                    {'action': 'save', 'target': 'screenshot', 'frame_id': first},
                ]:
                    result = await tool('propose_export', **proposal)
                    assert result.structuredContent['requires_app_confirmation']
            if extended:
                assert 'Prior data' in prompt and first in prompt
            # Keep each running state observable through one inbox refresh.
            await asyncio.sleep(2)

    visual = {
        'version': 1,
        'html': (
            '<div class="columns"><article><small>PROJECT LANTERN</small>'
            '<h1>From lobby to call</h1>'
            '<p>Two captures, 15 seconds apart. The actual join time falls between observations.</p>'
            f'<button data-frame="{before}">Join screen</button> '
            f'<button data-frame="{first}">First in-call frame</button></article>'
            f'<section><div><figure id="a"><img data-frame="{before}" alt="Join screen">'
            '<figcaption>Waiting to join</figcaption></figure>'
            f'<figure id="b"><img data-frame="{first}" alt="Call controls">'
            '<figcaption>Call controls visible</figcaption></figure></div>'
            '<input type="range" id="step" aria-label="Compare captures"></section></div>'
        ),
        'css': '.columns{display:grid;grid-template-columns:1fr 1fr;gap:24px;align-items:center}',
        'js': "onSlide('step', ['a','b']);",
    }
    text = (f'[Join screen](openrelife://frame/{before}) followed by the '
            f'[first observed in-call frame](openrelife://frame/{first}). '
            'The exact join time is unknown.')
    if 'Only show the first observation' in prompt:
        assert 'Prior data' not in prompt and 'Previous conversation' in prompt
        assert 'Compare the Project Lantern' in prompt and 'first observed in-call frame' in prompt
        print(json.dumps({'answer': f'[First observation](openrelife://frame/{before}) shows the join screen.'}))
    elif extended:
        text += f' [Later capture](openrelife://frame/{after}).'
        print(json.dumps({'answer': text, 'visual': visual}))
    else:
        print(text + '\n```openrelife-visual\n' + json.dumps(visual) + '\n```')


if __name__ == '__main__':
    asyncio.run(main())
