param([switch]$Check,[switch]$Desk)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $project
try {
    $toolsRoot = if ($Desk) { $env:WHALECALL_TOOLS_ROOT } else { $project }
    $python = (Resolve-Path -LiteralPath (Join-Path $toolsRoot '.artifacts\field\venv\Scripts\python.exe')).Path
    if (!$Check -and !$Desk) {
        Write-Host ''
        Write-Host '鲸语 · 通话测试'
        Write-Host '  1   本机插话演练   60 秒 · 固定台词 · 不需要密钥'
        Write-Host '  2   小雪鱼实时通话 30 秒 · 声音发送给豆包 · 可能计费'
        Write-Host '  3   只测豆包连接   无需 QQ · 不发送语音 · 可能计费'
        Write-Host '  4   豆包合成短句   无需 QQ · 只发固定合成语音 · 可能计费'
        Write-Host '  5   豆包主动判停   无需 QQ · 合成短句后等待 240 ms 提交 · 可能计费'
        Write-Host '  6   浏览器直连语音 无需 QQ · 本机网页麦克风 · 可能计费'
        Write-Host '  0   退出'
        $choice = Read-Host '请选择 1、2、3、4、5、6 或 0。请勿在此输入密钥'
        if ($choice -notin '1','2','3','4','5','6') { exit 0 }
        if ($choice -eq '6') {
            & $python -I scripts/direct-panel.py
            exit $LASTEXITCODE
        }
        if ($choice -in '3','4','5') {
            $diagnostic = if ($choice -eq '5') { '--sample-commit' } elseif ($choice -eq '4') { '--sample' } else { '--probe' }
            & $python -I scripts/call-panel.py $diagnostic
            exit $LASTEXITCODE
        }
    }
    $source = (Resolve-Path -LiteralPath (Join-Path $toolsRoot '.artifacts\field\KoishiRTC-source')).Path
    $revision = & git.exe -C $source rev-parse HEAD
    if ($LASTEXITCODE -or $revision -ne 'debcea3aca035b6b81ea87fc380096ad77d4dbc8') {
        throw '请核对本机媒体桥版本。'
    }
    $changes = & git.exe -C $source status --porcelain --untracked-files=no
    if ($LASTEXITCODE -or $changes) { throw '媒体桥源文件有变化，请先核对。' }
    $env:WHALECALL_MEDIA_MODULE = (Resolve-Path -LiteralPath "$source\bridge\daemon.mjs").Path
    $null = Get-Command Get-AudioDevice
    & node.exe scripts/cable-check.mjs --check
    if ($LASTEXITCODE) { throw '请核对 A/B 虚拟线路。' }

    if ($Check) {
        & node.exe scripts/manual-seed.mjs --check
        exit $LASTEXITCODE
    }

    $mode = '--rehearse'
    if ($choice -eq '2') {
        & node.exe scripts/manual-seed.mjs --check
        if ($LASTEXITCODE) { throw '请检查本地小雪鱼语音预设。' }
        $mode = '--seeduplex'
    }
    $paths = @(Get-Process -Name QQ -ErrorAction SilentlyContinue |
        Where-Object { $_.Path } | Select-Object -ExpandProperty Path -Unique)
    if ($paths.Count -ne 1 -or $paths[0].StartsWith($toolsRoot+'\',[StringComparison]::OrdinalIgnoreCase)) {
        throw '请确认普通 QQ 已打开，且只有一个客户端程序路径。'
    }
    $env:WHALECALL_QQ_EXE = $paths[0]
    if ($Desk) {
        [Console]::WriteLine((@{qq=$paths[0];pwsh=(Join-Path $PSHOME 'pwsh.exe')} | ConvertTo-Json -Compress))
        exit 0
    }
    Write-Host '本工具不会拨打、接听或挂断 QQ 电话。请在小窗核对通话对象和线路。'
    & $python -I scripts/call-panel.py $mode
    exit $LASTEXITCODE
} catch {
    Write-Host "未启动测试。$($_.Exception.Message)" -ForegroundColor Yellow
    exit 1
}
