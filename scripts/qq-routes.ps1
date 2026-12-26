# Copyright (c) 2026 xueheyezi and WhaleCall contributors.
# SPDX-License-Identifier: AGPL-3.0-only
# Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.

# Read active sessions only. No audio capture, no changes to endpoints, and no
# enumeration of QQ accounts. This is advisory information for a human operator.
$ErrorActionPreference = 'Stop'
if (-not $env:WHALECALL_QQ_EXE -or
    -not [IO.Path]::IsPathFullyQualified($env:WHALECALL_QQ_EXE) -or
    [IO.Path]::GetFileName($env:WHALECALL_QQ_EXE) -ne 'QQ.exe') {
    throw 'Set WHALECALL_QQ_EXE to the verified QQ application.'
}
$qqIds = @(Get-Process -Name QQ -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $env:WHALECALL_QQ_EXE } | Select-Object -ExpandProperty Id)
$expected = @{ Playback = 'CABLE-A Input (VB-Audio Cable A)'; Recording = 'CABLE-B Output (VB-Audio Cable B)' }
$state = @{ Playback = 'idle'; Recording = 'idle' }
$otherB = $false
$available = @(Get-AudioDevice -List)
foreach ($side in $expected.Keys) {
    $devices = @($available | Where-Object { $_.Type -eq $side -and $_.Name -eq $expected[$side] })
    if ($devices.Count -ne 1 -or $devices[0].Default -or $devices[0].DefaultCommunication) {
        $state[$side] = 'unsafe'
        continue
    }
    foreach ($device in $available | Where-Object { $_.Type -eq $side }) {
        $sessions = $device.Device.AudioSessionManager.Sessions
        for ($index = 0; $index -lt $sessions.Count; $index++) {
            $session = $sessions[$index]
            if ($session.State.ToString() -ne 'AudioSessionStateActive') { continue }
            if ($session.ProcessID -notin $qqIds) {
                if ($device.Name -eq $expected.Recording) { $otherB = $true }
                continue
            }
            if ($device.Name -ne $expected[$side]) {
                $state[$side] = 'other'
                continue
            }
            $endpoint = $device.Device.AudioEndpointVolume
            $stream = $session.SimpleAudioVolume
            if ($endpoint.Mute -or $stream.Mute -or $endpoint.MasterVolumeLevelScalar -le 0 -or $stream.MasterVolume -le 0) {
                $state[$side] = 'muted'
            } elseif ($state[$side] -eq 'idle') {
                $state[$side] = 'ready'
            } elseif ($state[$side] -eq 'ready') {
                $state[$side] = 'multiple'
            }
        }
    }
}
[pscustomobject]@{ speaker = $state.Playback; mic = $state.Recording; otherCapture = $otherB } | ConvertTo-Json -Compress
