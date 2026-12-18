"""Bounded visual answer envelopes. Only the app renderer interprets their content."""
import json
import re


EXPORT_PROMPT = """The app already lets the user copy or save the Markdown answer, a visual as PNG,
or an individual screenshot as PNG. When the current user asks for an export, use propose_export
with action "copy" or "save" and target "answer", "visual", "screenshot" or "text". Supply frame_id
only for a screenshot already returned by the archive. For a precise excerpt use target "text"
and supply only that exact text (up to 8192 UTF-8 bytes). Propose up to four items per turn.
Only the user can confirm these actions in the app. Never claim an export has happened,
read or write the clipboard, choose file paths, or put export controls in your generated markup.
"""

VISUAL_PROMPT = """Write a concise, complete Markdown answer with screenshot citations first.
The Markdown must stand alone if the visual is unavailable. Put interaction hints in the visual itself.
The app already supplies a source viewer, thumbnail filters and navigation. Plain Markdown is the
default. If a custom view helps or the user requests one, freely design a compact visual answer.
You may combine built-in controls with original layouts, illustrations and interactive diagrams.
Show each image once and keep headings short. Do not invent counts or treat observations as durations.
Append one final fenced block labelled openrelife-visual
containing a single JSON object {"version":1,"html":"...","css":"...","js":"..."}.
Use only retrieved frame IDs. No system UI, actions on files or deletion controls. Use quoted
attributes and simple classes. Allowed tags: section article div figure figcaption h1-h4 p span b
strong em small ul ol li br time button img meter input[type=range]. Use <img data-frame="TIMESTAMP"
alt="..."> for a preview or <button data-frame="TIMESTAMP"> to select a source in the strip. Only the app can open the inspector. No urls or inline style.
Optional: design up to eight named source filters with <button data-frames="ID1 ID2">Short label</button>
using 1–40 retrieved IDs per group. Use short aria-labels up to 60 characters. Clicking filters the
built-in viewer. It already has All, Cited, Images loaded, Candidates and chronological controls.
Draw arbitrary graphics using inline <svg viewBox="0 0 400 240" aria-label="..."> with g, path, circle,
ellipse, rect, line, polyline, polygon, text, tspan and title. Use plain numeric coordinates, hex fill
and stroke, stroke-width, stroke-dasharray, opacity and text-anchor. No external resources, CSS inside
SVG, event attributes, links or references. Keep graphics and their legends visible together. Wrap graphics in HTML buttons for interactive filters.
Use a dark canvas. Style one .class at a time, no descendant selectors, functions or pseudo classes.
Only use color/background (hex), display:flex or grid, grid-template-columns:1fr 1fr, flex, flex-wrap,
gap, align-items, justify-content, padding, margin, border, border-radius, font-size, font-weight.
HTML attributes: class, id, alt, aria-label, data-frame, data-frames. A slider looks like <input type="range"
id="step" aria-label="Compare captures">. Omit min/max/value, hidden and style attributes.
JS supports ONLY these bindings: onClick('buttonId', () => show('panelId'));
onClick('buttonId', () => cite('TIMESTAMP')); onSlide('sliderId', ['p1','p2']);
show and onSlide switch between sibling panels identified by id. Use actual ids and accessible labels.
Use at most 160 elements, 10 levels deep, with up to 5 nested flex/grid containers (at most 3 grids).
HTML/CSS/JS limits are 24/8/4 KiB. Omit the block for simple answers or if evidence is unavailable.
"""
_FENCE = re.compile(r'(?m)^[ \t]*```openrelife-visual[ \t]*(?:\r?\n|$)')
_END_FENCE = re.compile(r'(?m)^[ \t]*```[ \t]*(?:\r?\n|$)')
_CITATION = re.compile(r'openrelife://frame/([0-9]{10,17})(?![0-9])')
_FRAME = re.compile(r"""data-frame\s*=\s*["']([0-9]{10,17})["']""")
_GROUP = re.compile(r'''data-frames\s*=\s*["']([0-9,\s]{10,760})["']''')
_LIMITS = {'html': 24576, 'css': 8192, 'js': 4096}


def validated_export(arguments, seen):
    """Accept only a proposal for a reviewable payload. No destination or authorization."""
    if not isinstance(arguments, dict):
        raise ValueError('Provide an export action and target')
    action, target = arguments.get('action'), arguments.get('target')
    if action not in ('copy', 'save') or target not in ('answer', 'visual', 'screenshot', 'text'):
        raise ValueError('Choose copy or save for answer, visual, screenshot or text')
    fields = {'action', 'target'}
    if target == 'screenshot':
        fields.add('frame_id')
        frame_id = arguments.get('frame_id')
        if not isinstance(frame_id, str) or not re.fullmatch(r'[0-9]{10,17}', frame_id) or frame_id not in seen:
            raise ValueError('Choose a screenshot ID already retrieved for this search')
    elif target == 'text':
        fields.add('text')
        text = arguments.get('text')
        if (not isinstance(text, str) or not text.strip() or len(text) > 8192
                or re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]', text)
                or len(text.encode('utf-8')) > 8192):
            raise ValueError('Provide a reviewable, nonempty excerpt of at most 8192 UTF-8 bytes')
    if set(arguments) != fields:
        raise ValueError('Only provide the fields required by this export target')
    return arguments.copy()


def validated_visual(value):
    """Enforce the transport contract. Markup and bindings are still untrusted."""
    if not isinstance(value, dict) or type(value.get('version')) is not int or value['version'] != 1:
        return None
    result = {'version': 1}
    for key, limit in _LIMITS.items():
        field = value.get(key, '')
        if not isinstance(field, str) or len(field) > limit:
            return None
        try:
            if len(field.encode('utf-8')) > limit:
                return None
        except UnicodeError:
            return None
        result[key] = field
    return result if result['html'].strip() else None


def _split_visual(text):
    # Hide unfinished payloads during streaming. For misplaced or repeated
    # blocks keep all surrounding Markdown, including citations after a chart.
    parts = []
    offset = 0
    while marker := _FENCE.search(text, offset):
        parts.append(text[offset:marker.start()].rstrip())
        end = _END_FENCE.search(text, marker.end())
        if not end:
            # Some CLIs append the closing fence directly to the final JSON line.
            tail = text[marker.end():].rstrip()
            if len(parts) == 1 and tail.endswith('```'):
                return parts[0], tail[:-3]
            break
        offset = end.end()
        if len(parts) == 1 and not text[offset:].strip():
            return parts[0], text[marker.end():end.start()]
    else:
        if not parts:
            return text, None
        parts.append(text[offset:])
    return '\n\n'.join(part.strip('\r\n') for part in parts if part.strip()), None


def presentation(run, loaded=()):
    """Separate the optional final block from streaming text and prioritise cited frames."""
    text = run.get('answer') or ''
    answer, payload = _split_visual(text)
    visual = None
    if run['state'] == 'completed':
        if payload is not None:
            try:
                visual = validated_visual(json.loads(payload))
            except (ValueError, RecursionError):
                pass
        elif answer == text:
            visual = run.get('visual')
    seen = run['seen']
    if not answer.strip() or not seen or run.get('external'):
        visual = None

    # Metadata searches can return far more than the UI cap. Do not lose a
    # late citation or evidence requested at high resolution to that limit.
    priority = [item['frame_id'] for item in run.get('exports', []) if item['target'] == 'screenshot']
    priority.extend(_CITATION.findall(answer))
    if visual:
        priority.extend(_FRAME.findall(visual['html']))
    priority.extend(loaded)
    if visual:
        for group in _GROUP.findall(visual['html'])[:8]:
            priority.extend(re.findall(r'[0-9]{10,17}', group)[:40])
    ids = dict.fromkeys(frame for frame in priority if frame in seen)
    ids.update(dict.fromkeys(sorted(seen)[:500]))
    result = {'answer': answer, 'visual': visual, 'evidence_frame_ids': list(ids)[:500]}
    if (run['state'] == 'completed' and not answer.strip() and not run.get('error')
            and (text != answer or run.get('visual'))):
        result['error'] = 'The agent returned a visual without a text answer. Ask for a written summary.'
    return result
