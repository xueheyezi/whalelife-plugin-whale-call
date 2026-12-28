# Copyright (c) 2026 xueheyezi and WhaleCall contributors.
# SPDX-License-Identifier: AGPL-3.0-only
# Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.

# ASCII bootstrap for Windows PowerShell 5.1, including a double-click from
# Explorer. Only this process and its children inherit the runtime path.
param([switch]$Check,[switch]$Desk)
$ErrorActionPreference = 'Stop'
$engine = (Get-Command pwsh.exe -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1).Source
if (!$engine -and (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue)) {
    $engine = Get-AppxPackage 'OpenAI.CodexPrimaryRuntime*' |
        Where-Object { $_.PublisherId -eq '3k8sg7r9htsxt' } |
        Sort-Object Version -Descending |
        ForEach-Object { Join-Path $_.InstallLocation 'dependencies\native\powershell\pwsh.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
}
if (!$engine) { throw 'PowerShell 7 (pwsh.exe) is required for the voice test.' }
$previous = $env:Path
try {
    $env:Path = (Split-Path -Parent $engine) + ';' + $previous
    $flags = @()
    if ($Check) { $flags += '-Check' }
    if ($Desk) {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $flags += '-Desk'
    }
    & $engine -NoLogo -NoProfile -File (Join-Path $PSScriptRoot 'voice-start.ps1') @flags
    exit $LASTEXITCODE
} finally {
    $env:Path = $previous
}
