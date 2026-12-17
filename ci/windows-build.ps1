# Run the same checks on hosted Windows and on an isolated build worker.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-Location (Join-Path $PSScriptRoot '..')
& "$PSScriptRoot\windows-server.ps1"

$node = "node-v24.15.0-win-x64"
curl.exe -fsSL "https://nodejs.org/dist/v24.15.0/$node.zip" -o node.zip
if ($LASTEXITCODE -ne 0) { throw "Cannot download Node" }
if ((Get-FileHash node.zip).Hash -ne "cc5149eabd53779ce1e7bdc5401643622d0c7e6800ade18928a767e940bb0e62") { throw "Invalid Node archive" }
tar.exe -xf node.zip
if ($LASTEXITCODE -ne 0) { throw "Cannot extract Node" }
$env:PATH = "$PWD\$node;$env:PATH"

node ci/test.cjs
if ($LASTEXITCODE -ne 0) { throw "Windows checks failed" }
npm.cmd ci --prefix electron-app --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw "Cannot install Electron dependencies" }

# app-builder-bin 4.0.0 pins this SHA-512. Exclude macOS symlinks so the
# Windows worker can package the application without administrator rights.
$env:ELECTRON_BUILDER_CACHE = "$PWD\.builder-cache"
$vendor = "winCodeSign-2.6.0"
$dest = "$env:ELECTRON_BUILDER_CACHE\winCodeSign\$vendor"
curl.exe -fsSL "https://github.com/electron-userland/electron-builder-binaries/releases/download/$vendor/$vendor.7z" -o "$vendor.7z"
if ($LASTEXITCODE -ne 0) { throw "Cannot download $vendor" }
if ((Get-FileHash "$vendor.7z" -Algorithm SHA512).Hash -ne "e8b408d9df413c2dd7b346684d07b5a37b4f880dbc73bf8f63af50f62fe90fc958e39a6c32d1ee2f0bf7bd1724895af7671d5c6cdc8b94147c493c0275c1f0b4") { throw "Invalid $vendor archive" }
& ".\electron-app\node_modules\7zip-bin\win\x64\7za.exe" x -bd -y "$vendor.7z" "-o$dest" '-x!darwin'
if ($LASTEXITCODE -ne 0 -or !(Test-Path "$dest\rcedit-x64.exe")) { throw "Cannot prepare $vendor" }

npm.cmd run build-win --prefix electron-app
if ($LASTEXITCODE -ne 0) { throw "Packaging failed" }
node electron-app/tests/backend-smoke.cjs electron-app/dist/win-unpacked/resources electron-app/dist/win-unpacked/OpenReLife.exe
if ($LASTEXITCODE -ne 0) { throw "Packaged Windows smoke test failed" }
$archive = @(Get-ChildItem electron-app/dist/OpenReLife-*-windows-x64.zip -File)
if ($archive.Count -ne 1 -or $archive[0].Length -eq 0) { throw "Expected one Windows ZIP" }
Get-FileHash $archive[0].FullName | Format-List
