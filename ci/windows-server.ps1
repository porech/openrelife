# OpenCV imports Media Foundation even when its GUI is disabled.
# Check desktop hosts without modifying their installed features.
$ErrorActionPreference = 'Stop'
if ($env:CI -ne 'true' -or ($env:GITLAB_CI -ne 'true' -and $env:GITHUB_ACTIONS -ne 'true')) {
    throw 'This bootstrap is limited to CI runners.'
}

$missing = @('mfplat.dll', 'mf.dll', 'mfreadwrite.dll') | Where-Object {
    -not (Test-Path "$env:SystemRoot\System32\$_")
}
if ($missing) {
    Write-Host "Missing media libraries: $missing"
    $edition = Get-ItemPropertyValue 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' InstallationType
    if ($edition -eq 'Client') {
        throw 'Install the Media Feature Pack on the Windows desktop runner before retrying.'
    }
    Import-Module ServerManager
    $result = Install-WindowsFeature -Name Server-Media-Foundation
    if (-not $result.Success) { throw 'Windows Media Foundation install failed' }
    Write-Host "Media Foundation installed. Restart required: $($result.RestartNeeded)"
}
foreach ($dll in @('mfplat.dll', 'mf.dll', 'mfreadwrite.dll', 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll')) {
    if (-not (Test-Path "$env:SystemRoot\System32\$dll")) {
        throw "Missing Windows runtime dependency: $dll"
    }
}
