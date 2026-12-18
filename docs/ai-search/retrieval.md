# Quick and Extended retrieval

## Contract

- `POST /api/agent/runs` accepts `query` and an optional `mode` of `quick` (default) or `extended`. To expand a completed in-app Quick search, submit the same query with `mode: "extended"` and `source_run_id`. The two runs keep distinct identities. The earlier answer excerpt and limited lists of candidates and image references enter the new command as untrusted evidence. No pixels, shell arguments or agent credentials are replayed. The new result inherits source dependencies so deleting an original source invalidates both results.
- The configured CLI decides which tools to call. Quick asks for a targeted first pass and small image reads, typically 720 px. Extended asks for missed evidence, distinct group members, missing OCR, neighbours and higher resolution where useful. These are instructions, not guarantees of exhaustiveness. Existing tool, transfer and time budgets still apply.
- `image_frame_ids` records successful `view_frame` calls in this run. Coverage counts distinct observed IDs including dependencies (`candidates`), loaded images (`images`), prior image references supplied but not loaded again (`reused_images`), pending and empty OCR among returned metadata and long gaps detected by `search_moments` or `neighboring_frames`. An image transfer does not prove that the agent interpreted it. A zero count does not prove complete coverage.
- The public MCP tool `search_moments` accepts the same filters as `find_frames`. It processes up to 100 matches per page, newest page first. Within each page it ranks `terms_any` matches, counting a title hit twice and an OCR hit once per term. The cursor advances by matched captures before grouping. Use `next_offset` rather than counting representatives. Both tools return excerpts centred on literal OCR matches, including matches beyond the first 400 characters.
- A group lists `frame_ids` when consecutive captures have the same app, title and whitespace-normalised OCR within the time bound. Empty and pending local OCR stay separate. `page_ocr_counts` covers the current page. For short windows, searching without text or OCR filters includes pending and empty OCR in a single call. A gap before a group uses the actual previous capture in the time range. The default gap threshold is 180 seconds.
- `identical_images` lists sets of byte-identical WebP files on the page. Only same-size candidates need local digest checks, capped at 16 MiB per call. Files absent from the lists may be distinct, missing or unchecked. No digest or image payload is included. Equal OCR alone never establishes visual equality. Use `view_frame` to verify actual content before relying on it.

## Reproduce the comparison

Run from the repository root on macOS with the development environment installed.

```sh
.venv/bin/python -m pytest -q tests/test_agents.py
.venv/bin/python tests/manual/compare_agent_retrieval.py
.venv/bin/python tests/manual/compare_agent_retrieval.py --providers custom codex claude --visual
```

The default comparison uses public stdio MCP and a deterministic custom command. The last command additionally uses the installed model CLIs with their existing authentication and can send synthetic evidence to those providers. Each run creates a fresh archive with capture disabled. Inspect `logs/retrieval-*/report.json`, the four distinct returned chat/document images and `archive/agent/traces` locally. Review the actual returned citations and claims. A completed command can still produce wrong results.

## Synthetic observation, 17 December 2026

A scoped lookup for “Telegram” returned the same 22 IDs via both public tools. The serialised MCP client result was 19,195 bytes for `find_frames` and 5,941 bytes for `search_moments` with three representatives. Local calls took 5.9 ms and 3.7 ms respectively. The wider time range contained 24 captures, including a chat with pending OCR and a documentation image with empty OCR.

| Codex CLI 0.175.0 | First citation | Completion | Local tool time sum | Tool bytes | Image reads | Correct citations | Extras |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Chats, Quick | 19.50 s | 19.76 s | 27 ms | 83,404 | 4 | 3 / 3 | 0 |
| Chats, Extended after Quick | 14.31 s | 14.83 s | 4 ms | 5,532 | 0 | 3 / 3 | 0 |
| Shapes, Quick | 12.53 s | 13.82 s | 31 ms | 49,588 | 3 | 1 / 1 | 0 |
| Shapes, Extended after Quick | 15.89 s | 16.92 s | 21 ms | 58,132 | 3 | 1 / 1 | 0 |

Both chat runs cited the native chat (`1789462805000000`) and browser chats (`1789462810000000`, `1789463395000000`). They excluded 21 identical documentation screenshots, reported a 485-second gap and recovered the chat without OCR. An earlier Extended trial before duplicate verification loaded all 24 screenshots. Here the Extended pass used prior findings and one grouped lookup. On a purely visual question, the second pass loaded all three images again at higher resolution. Each pass cited the yellow circle (`1789464410000000`) and excluded the square and red circle.

These are individual observations on duplicate-heavy synthetic data, not a latency guarantee. Extended times are additional to Quick. First citation is sampled by polling approximately every 250 ms. Tool bytes in the table are backend response sizes, distinct from MCP client serialisation above. Wall time includes provider, CLI, startup, transport and polling overhead. The local tool sum alone cannot isolate inference time. The installed Claude CLI stopped before its first MCP call because its OAuth session expired, so no Claude performance numbers are available.
