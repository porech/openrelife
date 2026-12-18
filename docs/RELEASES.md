# Desktop checks and releases

## What runs where

| Trigger | Required checks | Output |
| --- | --- | --- |
| GitLab branch or merge request | Linux x64 or ARM64, Windows x64, lint of both GitHub workflows | JUnit reports and a private Windows ZIP for seven days |
| GitHub pull request, main or Windows release branch | Linux x64, Windows x64, Apple Silicon and Intel macOS | Test results and a tested unsigned Windows ZIP on push |
| GitHub Release workflow, Run workflow on main | Same checks, macOS signing and packaged launch | Two DMGs, Windows ZIP and SHA256SUMS as temporary Actions artifacts |
| GitHub push of a matching stable tag on main history | Same checks, signed artifact verification | GitHub Release with both DMGs, Windows ZIP and SHA256SUMS |

GitLab suppresses duplicate push pipelines when a merge request is open and
ignores tags. Windows and Linux remain experimental. GitLab produces an
unsigned test build. Use only a verified GitHub Actions build for public
Windows previews. The macOS job on
GitLab is opt-in via `OPENRELIFE_MACOS_CI=1` for namespaces with access to
[GitLab hosted macOS runners](https://docs.gitlab.com/ci/runners/hosted_runners/macos/).

## Private GitLab runners

The default tags are `saas-linux-small-amd64` and
`saas-windows-medium-amd64`. Set `OPENRELIFE_LINUX_RUNNER_TAG` to select
a Docker runner on Linux x64 or ARM64. The job checks the architecture before
downloading actionlint and uv. Set `OPENRELIFE_WINDOWS_RUNNER_TAG` for a
trusted Windows x64 PowerShell runner. Removing the overrides restores the
hosted defaults.

For a separate Windows build machine, set `OPENRELIFE_WINDOWS_BRIDGE=1`.
This replaces the Windows job with `windows-remote`. Provision a project-locked
runner tagged `openrelife-windows-bridge` on a trusted host, disable untagged
jobs, and limit concurrency to one. The host supplies the site-specific
`/usr/local/bin/orl-windows build` command. It must:

1. Export only the tracked build and test inputs for the checked-out commit.
   Keep the Git repository, CI variables and credentials on the trusted side.
2. Run `ci/windows-build.ps1` under a non-administrator account in an isolated
   directory on Windows x64. Set the CI flags explicitly. Provide Media
   Foundation, the x64 Visual C++ runtime and access to Python 3.11.
3. Return `reports/pytest.xml` and the single unsigned ZIP under
   `electron-app/dist/`. Verify the transfer, remove the remote workspace,
   and fail the job on errors or missing outputs. Only the trusted runner
   uploads artifacts to GitLab.

A remote build host can read the staged code and change its outputs. Use
only trusted branches and treat the preview as a test artifact. Keep signing
keys and personal data off build workers. Both Windows jobs use a private
electron-builder cache without the macOS symbolic links. When upgrading
app-builder-bin, check the winCodeSign version and SHA-512 in
`ci/windows-build.ps1` against the new binary.

## Reproduce the checks

Use Node 24.15 or a newer supported 24.x with npm. From the repository root:

```sh
node ci/test.cjs
```

This downloads the host's verified uv binary, syncs the project's Python 3.11
environment from the lockfile and runs the launcher and viewer gesture tests,
synthetic backend test, an MCP stdio read and Python tests. Use a fresh checkout.
The command updates `.venv`.

Both Linux CI jobs also check agent-generated markup, interactions and the
examples in `docs/AGENT_VISUALS.md`. These tests use jsdom and need no native
canvas build.

```sh
npm ci --prefix electron-app --ignore-scripts --no-audit --no-fund
node --test electron-app/tests/agent-visual.test.cjs
```

On macOS, run the same npm install step before rebuilding canvas for the
additional DOM and command sandbox tests.

```sh
npm rebuild --prefix electron-app canvas
node --test electron-app/tests/agents.test.cjs
```

The Python and npm lockfiles travel with the source. Refresh them explicitly
when versions change. Build jobs use the same resolved dependencies as the
test jobs. For uv upgrades update the archive digests in
`electron-app/scripts/download-uv.js` from the official release. Ordinary
`npm ci` runs the download hook. With lifecycle scripts disabled, call the
download script explicitly before packaging.

On Intel macOS, uv installs PyJWT without the optional asymmetric OAuth
client dependency. OpenReLife uses local MCP stdio and a scoped loopback
token. The dependency would otherwise require compiling cryptography on
end-user machines since [upstream stopped shipping Intel wheels](https://cryptography.io/en/latest/changelog/).
Revisit this override before adding an OAuth client or changing the MCP SDK.

## Windows x64 preview

Install the [Microsoft Visual C++ v14 x64 runtime](https://aka.ms/vc14/vc_redist.x64.exe)
and, on Windows N or KN, the Media Feature
Pack. [OpenCV requires media DLLs](https://pypi.org/project/opencv-python-headless/4.11.0.86/)
even with the headless wheel. Only ephemeral Windows Server CI jobs use
`ci/windows-server.ps1` to provision Media Foundation. No shared VM is managed
by this pipeline. The installer is never run by OpenReLife. On a clean
Windows 11 desktop, a missing runtime can appear as WinError 126 loading
PyTorch c10.dll. The packaged launcher checks system DLLs before recording.
Viewing with `--no-capture` does not require the semantic model at startup.

On an isolated Windows x64 desktop, run the shared checks first, then:

```powershell
npm.cmd ci --prefix electron-app --ignore-scripts
npm.cmd run build-win --prefix electron-app
node electron-app/tests/backend-smoke.cjs electron-app/dist/win-unpacked/resources electron-app/dist/win-unpacked/OpenReLife.exe
```

The test creates a short-lived archive with spaces and Unicode in its path.
It uses the bundled uv, checks native modules, starts the backend without
capture, verifies HTTP authorization and launches the packaged viewer with
the prepared environment offline. The hidden test disables shortcuts,
fullscreen, protocol registration and remote stylesheets. A successful test
does not qualify real screen recording, private windows, tray interactions,
mixed DPI, OCR inference, upgrades or the installed CLI sandbox.

For manual testing reserve an exclusive disposable session. Do not start a
second copy against someone else's store or change another test's desktop.
Use a fresh directory, an unused loopback port in its `settings.json` and
`OpenReLife.exe --storage-path=<directory> --no-capture --show` first.
Only exercise recording with synthetic content in an exclusive session.
Confirm quit releases the port. Record OS, architecture, digest, timings and
the result. Keep screenshots, logs and passwords out of Git and CI artifacts.
The first install needs network access for Python and model dependencies.
On Windows, test installed agents on a synthetic archive before shipping.
Verify command review, user profile writes, cancellation and the copied MCP settings
for JSON clients, PowerShell and Command Prompt.

## Rehearse and publish on GitHub

The default mode keeps the macOS key on the signing machine. Check public
main, all tags, draft releases, other release branches and active builds before
selecting the next patch. Repeat the check immediately before publishing.

1. Run GitHub CI on the proposed commit. Download the `windows-x64` artifact
   from the successful run for that exact SHA. Extract its unsigned ZIP.
2. Build both macOS DMGs locally from the same clean commit using the existing
   keychain. Verify the app signatures, certificate fingerprint and both
   disk images as in `ci/sign-macos.sh`. Smoke-test the packaged backend in
   an isolated archive. Never upload the private key to a test worker.
3. Put exactly the two DMGs and Windows ZIP in an empty directory. Run
   `python3 ci/release.py --assets <directory>` and verify the resulting
   `SHA256SUMS`. Push the commit to main and its new annotated tag without
   force. Verify the tag, upload all four files to a draft, check the hashes
   and publish with the Windows limitations in the notes. Never overwrite a
   published release or move a tag.

### Optional automated signing

Enable `OPENRELIFE_AUTOMATED_SIGNING=1` as a GitHub repository variable only
after configuring the signing environment. Otherwise the Release workflow
only validates the version and tag. Do not publish manually in automated mode.

1. Configure a protected `macos-signing` environment on the public repository.
   Restrict deployments to main and release tags. Add `CODESIGN_P12_BASE64`
   and `CODESIGN_P12_PASSWORD` for the **existing** [signing identity](CODESIGN.md).
   Keep the private key out of GitLab and the checkout. Protect release tags
   and limit who may push them. The signing job uses a temporary keychain,
   checks the established certificate fingerprint and fails if it changes.
2. Increment the patch in `pyproject.toml` and `electron-app/package.json`.
   Run `uv lock` and `npm install --prefix electron-app --package-lock-only --ignore-scripts`.
   Commit both lockfiles. Run `python3 ci/release.py` with Python 3.11+.
3. Review the private pipeline. Promote the reviewed commit to public main
   through the normal maintainer workflow. Run **Release** manually from main
   before tagging. Check both downloads and `shasum -a 256 -c SHA256SUMS`
   from the directory containing both DMGs, the Windows ZIP and the manifest. Verify upgrade
   behavior and retained recording permissions on a test machine.
4. Only then push the exact annotated `v1.1.N` tag to the public repository.
   The workflow checks both version files, the npm lock, the next sequential
   stable patch, the tagged commit and main ancestry. The reusable CI must pass
   before signing. Only the final publish job has repository write access.
5. On failure inspect the first failing job. Re-run failed jobs for transient
   failures only after checking the tag, release and any partial draft.
   The workflow does not overwrite existing releases. Correct source defects
   through review and rehearse again. Never move a published tag.

The October 2026 [design](superpowers/specs/2026-10-05-release-pipeline-design.md)
predates the current DOM suite, which uses canvas. This implementation keeps
canvas and tracks the Python lock to ensure every runner packages the same
dependency set. Homebrew and other distribution channels remain separate work.

For repeated rehearsals keep the private clone powered off between sessions.
Keep its complete backing chain, TPM state and firmware variables outside the
repository and independent of the source VM. Retain the clone through issue
resolution and merge request qualification. Use a fresh synthetic archive for
each first-run check, even when reusing the machine.

Check a frame link before the first normal opening. The target image should
load without presenting the search introduction. Check Settings, Escape,
tray reopen, close, shortcut handling, a second executable invocation and
clean quit. Record the frame ID, visibility transitions, listener release and
process counts. Treat a shortcut callback test separately from OS registration.

Exercise OCR with disabled recognition first, then enable it on a pending
synthetic frame. A cold Windows CPU worker has a ten-minute minimum timeout
budget. Verify that the viewer responds during inference and that the frame
is searchable over MCP after restarting the app. A zero embedding only
qualifies text search. Run the [Windows command and packaged Hermes checks](AGENT_INTEGRATION.md#windows-command-qualification).
Verify that cancellation and timeout stop the process tree. Keep the packaged
rejection check for unsupported commands.
