# Agent integration reference

Choose Codex, Claude or a custom command on Windows or macOS, or [Hermes on Windows](#hermes-on-windows) in **Settings → AI & agents → Ask AI**.
The command uses its CLI login and may send retrieved content to its model provider.

## Using AI sessions

On first use, OpenReLife checks for the selected executable without starting it.
Review what the command may share. **Continue** opens an empty draft, while
**Start search** submits a typed question. If the command is missing, open
Settings and choose an installed agent. Saving settings alone sends nothing.
OpenReLife remembers a local fingerprint of the reviewed command and asks
again if the preset, command line or executable path changes. This is a desktop
confirmation, not authentication for the separately protected control API.

**More details** shows the recorded preset, search mode, elapsed time,
tool calls, bytes returned by archive tools and coverage when available.
These figures describe the app's responses to the CLI. They cannot establish
which data the CLI forwarded to a remote model or how long a provider kept it.

Use **Ask AI** or Cmd/Ctrl+Enter with a query in the archive search bar
to start a Quick search. The bar clears when the app accepts that draft.
A rejected submission keeps it. Edits made while the request was in flight
stay in the bar. Each search has its own ID, command snapshot and bubble.
The configured agent can call `set_session_title` once with a neutral title
of up to three words. Until then the app shows a short local ID.

- **Esc** or **Run in background** hides the viewer while work continues.
  Click × or the blurred background to close just the panel and browse the
  archive. The search keeps running and its bubble reopens the conversation.
  The square Stop button cancels the selected request.
  Keep the desktop app running. Quitting terminates active commands and marks
  unfinished searches, including queued ones, as interrupted.
- Completion, timeout or failure in the background requests a generic desktop
  notification. Click to open that specific session. Delivery depends on OS
  permissions and Focus settings. Session bubbles work without notifications.
- Select a bubble to reopen a conversation at the last reading position in
  this viewer. A notification goes straight to its result. Scroll vertically
  through saved answers or use the marks on the left. Hover or focus to
  preview a question and answer, then click or press Enter to jump. Earlier
  turns load near the viewport or on demand. At the end, the last answer stays
  just above the composer. Scroll up to keep your reading position.
- Send a follow-up with **Enter** or the arrow. **Shift+Enter** inserts a line
  break. The composer continues the latest answer. Use **Reply** on a previous
  answer to use that turn's context instead. The pencil copies the latest
  question to a new search, while the plus opens a blank draft.
- Each reply starts a new Quick command in the same conversation. It receives
  the original question, excerpts of up to three recent turns, bounded visual
  markup and source references, including recent activity time windows. Earlier
  messages remain unchanged. No image pixels or deletion proposals are inherited.
- Use the copy and save icons below an answer to export its current view. A
  visual exports as a static PNG. **Read text** switches both actions to Markdown.
  The screenshot inspector has its own pair for the full-resolution image.
  [Export controls and proposals](AGENT_VISUALS.md#copying-and-saving) require a
  deliberate click. The native save dialog starts in the system Downloads
  folder. You can choose a different destination each time.
- The red trash icon or a completed bubble's × removes all saved turns from the
  main bar and the overflow list, including after restart. Archive screenshots,
  pending review proposals and local execution traces are separate. A running
  bubble's × only hides it until reopened from overflow or its notification.
- **Quick** asks the agent to read titles and text first and load relevant or
  ambiguous screenshots. In an empty Ask AI panel, toggle the magnifier
  **Deep search** before submitting for more visual and chronological checks.
  You can also enable it once during an active Quick search. The question,
  bubble, evidence and run ID stay the same. The button glows while working
  unless reduced motion is enabled.
- A queued search receives the updated instructions at launch. A command
  already running receives them with its next successful archive read in the
  top-level `search_update` field. If it finishes successfully before another
  read, the app invokes the command once more for a read-only review using
  the remaining time and tool budget. This can consume additional model tokens.
  If that review fails or times out, the app keeps the initial text answer
  and marks the review incomplete. Only the final outcome can trigger a
  completion notification.
- **Search deeper** sits beside **Reply** on Quick answers that used archive
  tools. It runs the same question again, adding an Extended turn with a
  bounded excerpt and source references. It does not hand
  image pixels to the next run. Both strategies use the same MCP interface.
  The installed command chooses its calls and may ignore the instructions.
- [Visual answers](AGENT_VISUALS.md) can provide comparisons and interactive
  layouts. **Read text** shows the cited Markdown alternative. The source
  strip starts with citations when available. Choose **All** to inspect
  candidates, or **Images loaded** for frames returned by `view_frame`.
  Hover or focus to preview, click to inspect and use horizontal swipes,
  Shift+wheel or the arrow keys to step through results. The inspector owns
  swipes while open. Click outside the photo or press Esc to return to the
  same answer. Close the AI panel to scrub the archive timeline.
  A checkmark records image transfer. It cannot certify
  the model's interpretation.
- Expand **More details** for search mode, duration, evidence counts and the execution trace.
  Coverage counts describe the returned subset. Missing OCR, observations
  more than three minutes apart by default and past references are shown
  separately. A gap does not prove inactivity. The strip is limited to 500
  distinct IDs with cited and loaded frames prioritised.

## Custom commands

A custom command receives search instructions and the question on stdin. It
can return plain text, cited Markdown or a single-line JSON object containing
`answer`, optional `title` and optional `visual`. Each command runs in a
private temporary directory. Use absolute paths for custom scripts.
`{mcp_config}` expands to the same generated MCP configuration path as
`OPENRELIFE_MCP_CONFIG`. There is no shell
interpolation of the question. A response from a command that did not use any
archive tools is explicitly marked as ungrounded.

## Local MCP access

**Settings → AI & agents → MCP** displays the stdio command for external MCP
clients. Register that command in the client's MCP configuration while
OpenReLife is running.
Copy the full command from Settings, including the absolute interpreter
and bridge paths, `-I -B` and `--connection`. The app maintains the private
connection file. On Windows, select JSON for clients with an `mcpServers` configuration.
Keep the executable and arguments separate. For a terminal, choose PowerShell
or Command Prompt to match the shell in use. The server waits for JSON-RPC
messages on standard input. Press Ctrl+C to stop it.

The bridge exposes these tools.

- `archive_status`: available dates, applications, counts and pending OCR.
- `activity_summary` estimates foreground time from consecutive captures of the same
  known foreground app over up to 31 days. Background work is unmeasured. By default, pairs over 30 seconds apart are excluded. It
  reports unobserved edges, gaps and changes of app separately, plus representative
  frame pairs for citations. Percentages use only the estimated intervals. These
  samples cannot establish active use. The full window is a deletion dependency,
  including frames outside the sample pairs and apps beyond the result limit.
- `find_frames`: bounded chronological listing with time, app, title, OCR text,
  any-term and OCR-state filters. A text query is not required.
- `search_moments` uses the same filters, returns match-centred excerpts,
  ranks each bounded page and groups adjacent repeated text. Entries with
  the same OCR can have different pixels. Only `identical_images` reports
  verified byte equality. See [measurements and examples](ai-search/retrieval.md).
- `semantic_search`: keyword/semantic ranking with time and app filters.
- `read_frames` and `view_frame`: paginated OCR or a size-limited screenshot.
- `neighboring_frames` and `find_intervals`: chronological context, capture
  gaps and groups of matching frames, for investigating observed events.
- `propose_deletion`: select individual instants or disjoint intervals. Pass an
  existing `selection_id` to add another batch to the same proposal.

Agents must distinguish an observed frame from a proven event start. Missing
captures or pending OCR mean incomplete evidence, not proof an event did not
happen. The tools expose screenshot citations as `openrelife://frame/<timestamp>`.

## Deletion stays in the app

An agent can propose candidates but cannot execute deletion through MCP. Open
**Review deletion timeline** to inspect only the proposed frames, their
thumbnails, dates, count and size. Exclude individual frames or reset/cancel the
selection, then use the app's existing confirmation button. The confirmation
is bound to the exact reviewed snapshot; newly captured or newly matching
frames are not silently included. If an agent appends to a proposal, the old
preview cannot confirm it until reloaded.

Pending proposals retain a link to the original request and its answer across
app restarts. Opening an empty panel restores the latest available context
without executing it again; **Show request** switches to a proposal's context.
**Discard proposal** removes only that proposal, keeping screenshots and search
data intact. Proposals from older versions whose context was not retained are
explicitly marked as unavailable; their original prompt is not reconstructed
from the agent's selection description.

Within the supported macOS command runner, an outer OS sandbox prevents direct
archive reads/writes, including resolved screenshot-directory symlinks. Archive
access goes through the scoped MCP API. Each worker gets its own workspace,
connection URL and temporary token. Access to sibling workspace contents
and the external client's reusable connection file is denied.
The sandbox denies direct access to macOS pasteboard services, pasteboard
cache files and the pbcopy and pbpaste executables. The app disables web
clipboard reads. Its export bridge only writes a user-selected item.
OpenReLife provides no MCP tool for reading clipboard contents.
The desktop's separate mutation
capability travels over a private pipe and is added only to the owned WebView's
requests. The HTTP interface now requires that capability outside the scoped
MCP endpoint: open the desktop UI rather than browsing the raw localhost URL.
External MCP clients retain their host's own OS permissions; registering this
server does not sandbox the entire external client.

On Windows keep the archive in a private user profile. With a custom storage
path, check the inherited permissions of the directory, database, images,
settings, connection file and `agent` subdirectories. A second standard user
should be unable to open these files. This check cannot establish isolation
from another process running as the same user.

### Windows command setup

Select an installed agent and review the command. OpenReLife checks PATH,
the user's local bin folder, npm and WinGet links. For installations elsewhere,
choose the executable in Settings. Codex and Claude accept edited arguments.
Known npm launchers use their native executable or Node directly. For other scripts use Custom command
with an explicit interpreter. Quote paths containing spaces. Configure your
provider in the installed CLI before starting Ask AI. The command can read
your files and use its provider. CLIs that need to write to a normal user
profile may require the external MCP connection.

With an explicit `CODEX_API_KEY` in the desktop environment, the Windows
Codex preset uses a disposable `CODEX_HOME` for each run. Keep credentials
out of the command field. A standard Codex profile can fail to start with
Access denied under the Windows write restrictions. If you use an account
login, connect from the installed Codex client via external MCP instead.
A successful test with a simulated provider does not verify account login.

### Hermes on Windows

1. Install Hermes for Windows and configure its model locally. OpenReLife reads
   the model from `%HERMES_HOME%\config.yaml` or `%USERPROFILE%\.hermes\config.yaml`.
   Use a model with a provider and a default model name. The Windows preset
   supports API-key configurations for OpenAI, OpenRouter, Anthropic, Nous and
   DeepSeek, plus a custom OpenAI-compatible endpoint. For a custom endpoint,
   set the base URL in Hermes. Only a key explicitly configured for that
   model is passed to the custom endpoint. OAuth-only profiles,
   attached gateways and custom plugins have not been qualified.
2. In **Settings → AI & agents → Ask AI**, select **Hermes**. Choose
   the absolute path to the trusted `hermes.exe`, or leave `hermes` if it is on
   the app's PATH. Do not enter credentials, a shell command or additional flags.
   Save and start a question. Allow time for a cold gateway to start.
3. Check the linked screenshots. Use **Stop** to cancel.

Only choose a CLI and model provider you trust. Hermes can read files with
your Windows account's permissions and send content to its provider. Each
question uses a temporary Hermes profile and the OpenReLife toolset. The app
passes the selected provider key through the child environment. It does not
copy the user's Hermes profile, reuse an existing gateway or grant the app's
deletion capability. Only the app can confirm and perform a proposed deletion.

### Windows isolation qualification

Installed agents and their children run with a [low integrity token](https://learn.microsoft.com/en-us/windows/win32/secauthz/mandatory-integrity-control).
Windows prevents them from writing to the normal medium-integrity archive.
The temporary workspace is labelled low. Other low-integrity locations may
also be writable. Use a private, local NTFS archive. Each run checks archive
labels and rejects reparse points, low-integrity objects and unsupported
volumes. Keep credentials and the archive outside the agent workspace. A
[Job Object](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)
contains the process tree from startup, including the gateway and scoped
stdio MCP server. Cancellation, timeout and parent exit stop the job.

Run `python -m pytest -q tests/test_windows_hermes.py` on Windows with the
Windows extra installed. The tests exercise direct and child writes, including
a permissive file ACL, and refusal of a low-integrity file. The separate
`windows_configured_runner_boundary` test covers a synthetic AppContainer client
with inherited MCP pipes. Only that test admits the synthetic command.
The packaged smoke test requires HTTP 403 for unqualified presets.

For an end-to-end check, run this in a noninteractive Windows worker session
with Node 24, a packaged app, a synced backend and a trusted Hermes install.

```powershell
node tests/manual/check_windows_search.cjs "C:\Test\OpenReLife.exe" "C:\Test\venv\Scripts\python.exe" "C:\Test\Hermes\hermes.exe"
```

The check uses an isolated archive, disables capture, configures a local
simulated model, saves the preset, asks for Aurora and opens the cited image.
It verifies the tool result and trace. It does not test a real provider account.
Omit the last argument to run the existing text-search restart checks instead.

## Traces, budgets and validation

Runs have identifiers and local JSONL traces under `agent/traces` in the data
directory. They record queries, redacted commands, public tool inputs, returned
frame identifiers, output hashes, byte counts, timings, CLI events, failures,
exit codes, cancellation and timeout. Image payloads are omitted from traces.
No hidden model reasoning is reconstructed. Source-dependent in-app answers
and traces are invalidated when their screenshots are deleted. Saved session
contexts retain bounded dependency maps across restarts, so unrelated deletion
does not clear them. Older traces without a known map, and contexts whose full
dependency map exceeds the limit, are conservatively invalidated on deletion.

When the app cancels a live external session, subsequent calls and pending
read results from that session are rejected. The trace records cancellation
and a finish time. A saved proposal retains that state across restarts.
The external client manages its own process lifetime and timeouts. Other
sessions remain available, including new connections from the same client.

Session contexts are private snapshots shared with proposal history, limited to
30 records, 2 MiB per record, 100 MiB overall and 30 days, pruned at startup and
when new contexts are created. An unfinished request is restored as interrupted
and is never automatically resumed.

Two in-app commands can run concurrently. Up to eight requests can be active
including the first-in, first-out queue. Each running request has a budget of
150 archive calls and about 30 MiB of tool responses. The default timeout is 300 seconds and can be
configured between 10 and 1800 seconds. Traces are capped per run and pruned to
100 MiB/30 days on startup; pending proposals are bounded to 20 files,
100 MiB and seven days.

## Development

Development checks use disposable synthetic archives, never the personal
capture store:

```sh
.venv/bin/python -m pytest -q
cd electron-app
node --test tests/*.test.cjs
cd ..
.venv/bin/python tests/manual/check_agents_public.py
.venv/bin/python tests/manual/compare_agent_retrieval.py
electron-app/node_modules/.bin/electron tests/manual/check_ai_sessions.cjs
```

The Electron session check replaces native notification delivery, fullscreen,
tray and global shortcuts. It runs the main process, preload and renderer
against a sandboxed custom command. Add `--check-codex` to exercise the
installed Codex preset with synthetic data. Use `--check-activity` for a
Codex-designed graphic and legend based on a five-minute synthetic period.
The fixture has 90 seconds of Code, 60 of Notes and 30 of Safari, with
120 seconds excluded from the estimated total. The provider comparison accepts
`--providers custom codex claude` and uses existing CLI logins.

The public test starts the normal backend with `--storage-path` and
`--no-capture`, exercises the real stdio MCP client and command runner, and
preserves failures and semantic checks under `logs/agent-integration-*`.
JavaScript tests use the product HTML and scripts in a simulated DOM; they
are not native visual acceptance. Validate the native layout on a Mac as well.
For an isolated desktop archive, the app also accepts `--storage-path=<path>`,
`--no-capture` and `--show`; `--backend-python=<absolute-path>` selects an
existing development interpreter instead of creating another environment.

The Python backend accepts `--storage-path <directory>` to choose the archive
location. Both the desktop launcher and the Python backend accept
`--primary-monitor-only` at startup. On Windows this restricts capture to the
display at the desktop origin. If no single display matches, capture skips
that cycle. Restart the app to change this option.
