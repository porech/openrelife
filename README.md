```
   ____                   ____       __      ____   
  / __ \____  ___  ____  / __ \___  / /   (_) __/__ 
 / / / / __ \/ _ \/ __ \/ /_/ / _ \/ /   / / /_/ _ \
/ /_/ / /_/ /  __/ / / / _, _/  __/ /___/ / __/  __/
\____/ .___/\___/_/ /_/_/ |_|\___/_____/_/_/  \___/ 
    /_/                                             
```

**OpenReLife is in active development.** Tested on macOS Apple Silicon (M1);
Intel builds are available but have not been tested on Intel hardware.
Windows and Linux support is experimental.

# Take Control of Your Digital Memory

OpenReLife records your screen and makes its text searchable, so you can find
past work or scroll back through your history. It is an open-source alternative
to Rewind.ai and Windows Recall, forked from [OpenRecall](https://github.com/openrecall/openrecall).

## Features

- **Screen history:** browse past screenshots on a timeline.
- **Local search:** find captured text with OCR and semantic search.
- **Storage controls:** choose capture quality, frequency and retention.
- **Privacy controls:** pause when inactive and skip supported private browser windows.
- **Local storage:** screenshots and search data stay on your device. Cloud AI is optional.

## Text recognition

A warning in the viewer opens **Settings → Capture** when OCR is paused.
After two consecutive worker failures, OpenReLife retries one screenshot
after a minute. Further failures double the wait up to one hour. Recovery
respects power settings and requires at least 10 GiB of free space.
Choosing **Disabled** keeps OCR off until you change the mode yourself.

The semantic search model loads from its local cache when available.
The first download or repair of an incomplete cache needs a connection.

## Ask your history

Ask questions about your screenshots with Codex, Claude or a custom command on Windows and macOS, or Hermes on Windows,
configured in **Settings → AI & agents**. A local MCP server also connects external
assistants. Your chosen command may send retrieved content to its cloud provider.
On Windows, only configure a command you trust. It runs with your permissions
and can modify or delete your files, including your archive.

Press **Cmd+Enter** to start a search. **Esc** hides the viewer while it runs.
Click the notification or a session bubble to return. The bar starts a
Quick search. Use **Search deeper** in the panel to check more screenshots. Answers can include
interactive comparisons and a strip of inspectable sources.

See the [agent integration reference](docs/AGENT_INTEGRATION.md) for setup and technical details.

## Install on macOS

1. Download the Apple Silicon or Intel DMG from [GitHub releases](https://github.com/porech/openrelife/releases).
2. Drag **OpenReLife.app** into **Applications** and open it.
3. Grant **Screen Recording** access when prompted. **Accessibility** access lets the app read window titles.

The app bundles `uv` and prepares its Python environment on first launch.

The app is self-signed and not Apple-notarized. If macOS blocks the first launch,
use **System Settings → Privacy & Security → Open Anyway**.
[Code-signing details](docs/CODESIGN.md).

## Windows 11 x64 preview

1. Download the **windows-x64.zip** file and **SHA256SUMS** from the same
   [GitHub release](https://github.com/porech/openrelife/releases).
   Compare the ZIP's SHA-256 with the manifest, for example with
   `Get-FileHash .\OpenReLife-1.1.23-windows-x64.zip -Algorithm SHA256` in PowerShell.
2. Extract the entire ZIP into a new folder. Keep the files together and run
   **OpenReLife.exe** as a standard user. The first launch needs internet access
   to prepare Python dependencies. OCR and semantic models may download later.
3. Use **Ctrl+Shift+Space** or the tray menu to open the timeline. If the shortcut
   is already in use, open **Settings → General → Keyboard shortcuts** from the
   tray. Choose another combination or **Off**, then save. You can also free the
   original shortcut in the other app and click **Retry**.
4. Use **Quit** in the tray before replacing the application folder. Keep the
   archive in your private Windows profile.

The ZIP and app are unsigned. Windows may warn about an unknown publisher
or block execution. Keep system protections enabled. The checksum verifies
file integrity only. For Ask AI, choose your installed agent in Settings. Use
[Hermes](docs/AGENT_INTEGRATION.md#hermes-on-windows), Codex, Claude or a
custom command. Agents can read your files and contact their providers.
You can also configure an external client via MCP.

Install the [Visual C++ v14 x64 runtime](https://aka.ms/vc14/vc_redist.x64.exe)
if needed. Windows N/KN editions also need the Media Feature Pack.

## Everyday use

- On macOS open the timeline with **Cmd+Shift+Space** or the menu bar icon.
- Search your history or use **Ask AI** for questions.
- Open settings with **Cmd+,**. Press **Esc** to close panels or hide the viewer.

The app continues recording in the background while the viewer is hidden.

## Build from source

See [desktop checks and releases](docs/RELEASES.md) for the Windows
x64 preview, isolated smoke tests and public release procedure.

On macOS install [uv](https://astral.sh/uv), Node.js 24.15+ and npm, then run:

```sh
git clone https://github.com/porech/openrelife.git
cd openrelife
./install.sh
```

The script installs dependencies and builds the app under `electron-app/dist/`.
Local signing requires the certificate described in [CODESIGN.md](docs/CODESIGN.md).

The backend uses Flask and the desktop UI uses Electron. The server port is
configurable in **Settings → Advanced**; open the UI through the desktop app.
For development and backend command-line options, see the
[technical reference](docs/AGENT_INTEGRATION.md#development).

## Uninstall

Quit OpenReLife and move the app to the Trash. This keeps your screen history.
To permanently remove that history too, delete its data directory:

| Platform | Default data directory |
| --- | --- |
| macOS | `~/Library/Application Support/openrelife` |
| Windows | `%APPDATA%\openrelife` |
| Linux | `~/.local/share/openrelife` |

If you configured a custom archive location, use that directory instead.

## Contribute

Bug reports and pull requests are welcome on [GitHub](https://github.com/porech/openrelife).
If OpenReLife is useful to you, consider starring the project.

## License

[GNU General Public License v2](LICENSE).
