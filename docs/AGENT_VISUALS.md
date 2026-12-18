# Visual answers for Ask AI

A configured CLI can return a complete Markdown answer and an optional interactive view. The viewer keeps the question, source strip, text switch, execution trace and deletion review outside the agent's presentation. Use a visual when it helps compare captures, trace changes over time or explain a pattern. A short text answer is enough for simple searches.

## Returning a result

Codex, Claude and custom text commands can append one final fenced block labelled `openrelife-visual` after the Markdown answer. The block contains a single JSON object. The example uses synthetic timestamps. Substitute IDs returned by MCP in the current run.

````markdown
The [join screen](openrelife://frame/1797238790000000) is followed 15 seconds later by the [first observed in-call frame](openrelife://frame/1797238805000000). The exact start is unknown.

```openrelife-visual
{
  "version": 1,
  "html": "<section class='layout'><article><small>PROJECT LANTERN</small><h1>From lobby to review.</h1><p>These observations are 15 seconds apart.</p><button id='a'>Lobby</button> <button id='b'>In call</button></article><div><figure id='intro'><img data-frame='1797238790000000' alt='Join screen'><figcaption>Ready to join</figcaption></figure><figure id='call'><img data-frame='1797238805000000' alt='Meeting controls'><figcaption>First in-call screen observed</figcaption></figure><input type='range' id='when' aria-label='Moment'><button id='source'>Select in-call source</button></div></section>",
  "css": ".layout { display:grid; grid-template-columns:2fr 3fr; gap:18px; align-items:center; }",
  "js": "onClick('a', () => show('intro')); onClick('b', () => show('call')); onSlide('when', ['intro','call']); onClick('source', () => cite('1797238805000000'));"
}
```
````

A custom command can also print a single line of JSON with an `answer` string, optional `title` and optional `visual` object.

```json
{"title":"Lantern review","answer":"[First observed in-call frame](openrelife://frame/1797238805000000). Exact start unknown.","visual":{"version":1,"html":"<h1>Lantern review</h1><img data-frame='1797238805000000' alt='Meeting controls'><button data-frame='1797238805000000'>Select screenshot</button>"}}
```

A visual needs a completed in-app run, a nonempty answer and archive evidence. The viewer can always show the text answer. Invalid envelopes or unsupported visual content fall back to text. Include citations and uncertainty in the text even if they also appear in the visual.

## Version 1

The renderer interprets a constrained language. It parses inert markup, creates fresh elements inside a contained shadow tree and applies validated style properties. It recognizes only the event bindings below. The agent gets no JavaScript execution context, network or filesystem access through the renderer. It cannot provide URLs, inline event handlers, navigation targets or new archive operations. The shadow tree isolates presentation. The parser, allowlists and app-owned handlers enforce the capability boundary.

- **HTML** is required, up to 24 KiB. Use `section article div figure figcaption h1 h2 h3 h4 p span b strong em small ul ol li br time button img meter input`. Quote attribute values. Use `id`, `class`, `aria-label`, `alt` for images, and `min`, `max`, `value` for meters. IDs and classes begin with an ASCII letter and contain up to 48 letters, digits, underscores or hyphens. Use up to six classes per element. The limit is 160 elements, ten levels deep.
- **Graphics** can be designed freely with inline SVG inside HTML. Use an explicit numeric `viewBox` and an `aria-label`. Available primitives include `g path rect circle ellipse line polyline polygon text tspan title desc`. Use numeric coordinates and sizes, colour names or hex colours for fill and stroke, opacity, stroke width, dash arrays, text anchors, rotation and translation. Keep geometry simple. The renderer rebuilds each element and rejects links, references, scripts, filters, animations, handlers, external resources and foreign content. Wrap a graphic in a button to connect it to sources.
- **Source groups** are optional. An agent can create up to eight labelled buttons such as `<button data-frames="1797238790000000 1797238805000000">Transition</button>`. Provide up to 40 distinct IDs from the current run separated by spaces and a label of up to 60 characters. Clicking the button filters the existing strip to the group. Click again or choose **All** to reset. The same inspector and keyboard controls work with any group.
- **Images** use `<img data-frame="TIMESTAMP" alt="Description">` for app-supplied thumbnails. Up to eight images are allowed. A `button` with `data-frame` selects that screenshot in the source strip. Use only IDs present in this run's evidence. Keep IDs as decimal strings.
- **CSS** is optional, up to 8 KiB. Use single-class selectors such as `.card` or simple groups such as `.labels, .caption`. Unsupported presentation rules are dropped. Write simple keywords, hex colours and short nonnegative numeric values with units such as `px`, `%` and `fr`. The available properties are `accent-color color background background-color font-size font-weight text-align line-height padding margin border border-radius width max-width display flex flex-wrap gap grid-template-columns align-items justify-content`. Use pixel sizes between 10 and 69 for type, and line heights between 1 and 2. Limit grids to six columns. Use explicit tracks or `repeat(3, 1fr)` with a count between one and six. Other CSS functions, imports, at-rules and inline styles are unsupported. Use up to 48 rules, 128 declarations and five nested flex/grid containers, including at most three grids. Deeper containers use block flow and retain their validated controls. The viewer adapts grids to a single column on narrow displays.
- **JS** is optional, up to 4 KiB. Use up to 24 bindings. Each button needs one binding, a `data-frame` or a `data-frames` attribute. Inputs must be labelled ranges with a slider binding. The app derives panel visibility and range bounds from the bindings, ignoring `hidden` and numeric input hints. Use literal single- or double-quoted arguments and the event forms below.

| Binding | Effect |
| --- | --- |
| `onClick('buttonId', () => show('panelId'));` | Show this target and hide other targets with the same parent. The first target is initially visible. |
| `onClick('buttonId', () => cite('TIMESTAMP'));` | Select a run source in the app-owned strip. |
| `onSlide('sliderId', ['first','second']);` | Bind `<input type="range" id="sliderId" aria-label="Moment">` to 2–24 distinct sibling targets. The slider sets the order and synchronizes buttons targeting those panels. |

## Copying and saving

The copy and save buttons below each answer apply to its current view. A visual exports as a static PNG of the selected state, including
the visible thumbnails. The export excludes the surrounding app. Switch to
**Read text** for Markdown with citations. Open a screenshot in the inspector
to copy or save its full-resolution PNG independently. Visual exports are
bounded to 4096 pixels per side and about 8 megapixels. Source screenshots
above 40 megapixels cannot be exported.

A configured in-app agent may use `propose_export` up to four times per turn.
Choose `action` of `copy` or `save` and a target from the following table.

| Target | Additional argument | Result |
| --- | --- | --- |
| `answer` | None | This turn's Markdown |
| `visual` | None | This turn's rendered visual as PNG |
| `screenshot` | `frame_id` | One previously retrieved source as PNG |
| `text` | `text` | Exact text shown for review, up to 8192 UTF-8 bytes |

Proposals do nothing until the user clicks the corresponding app control.
The agent receives no file path, clipboard data or confirmation. Saved and
copied content can leave the private archive. Removing a chat cannot recall
those copies. External MCP clients do not receive this proposal tool.

## Reviewing evidence

The strip shows up to six thumbnails per page. Hover or focus to preview. Click a thumbnail or **Inspect** to view the original. Use the overlay arrows, horizontal trackpad gestures, Shift+wheel or the arrow keys to step between screenshots and Esc to return. **Open in archive** navigates the main viewer. Unavailable frames cannot be opened from the inspector.

The filter buttons distinguish citations, images loaded by the configured agent and remaining candidates. For results spanning multiple moments, **Browse by time** selects a group of observations up to three minutes apart from each neighbour. A break between matches does not imply a gap in the underlying recording. A checkmark records an image response from the archive. It cannot establish the model's interpretation or the correctness of a claim. A cited frame may have been located solely through text. A capture documents an observation at a specific time. Check neighbouring frames and gaps before inferring boundaries.

For implementation checks run `node --test electron-app/tests/agent-visual.test.cjs` with the Electron development dependencies installed. For a full workflow use the isolated [session fixture](../tests/manual/check_ai_sessions.cjs).
