/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { endpoint } from './routes.ts';

// Matching this profile establishes file compatibility only. See THIRD_PARTY_NOTICES.md.
export const profile = {
  version: '9.9.36-53644',
  hash: '199a6e8d2849908ce33ea21085be702b69ee6938a67191b3e0dbe753caab93ac',
} as const;

export type Inventory = {
  listeners?: {port:number; local:boolean}[] | null;
  versions: string[];
  hash: string | null;
  endpoints: { direction: 'render' | 'capture'; name: string }[] | null;
};

function findPairs(endpoints: NonNullable<Inventory['endpoints']>) {
  const lines = new Map<string, Set<string>>();
  for (const { name, direction } of endpoints) {
    // Explicit VB-CABLE names only. Extra channel endpoints are not separate lines.
    const key = endpoint(name,direction==='render'?'INPUT':'OUTPUT');
    if (!key) continue;
    if (!lines.has(key)) lines.set(key, new Set());
    lines.get(key)!.add(direction);
  }
  return [...lines].filter(([,sides]) => sides.size === 2).map(([name])=>name).sort();
}

function serviceChecks(listeners:Inventory['listeners']) {
  return (['QQ 控制桥','QQ 音视频服务','媒体桥'] as const).map((name,i)=>{
    const port=[6110,6111,6120][i];
    const matches=listeners?.filter(l=>l.port===port);
    const ok=!!matches?.length && matches.every(l=>l.local);
    const message=!matches?'无法查询监听状态。':!matches.length?'未监听。'
      :ok?'仅本机监听，服务身份待核实。':'存在非 127.0.0.1 监听，请核对。';
    return {name,ok,detail:'默认端口 '+port+' · '+message};
  });
}

export function assess(inv: Inventory) {
  const matches = inv.versions.length === 1 && inv.versions[0] === profile.version;
  const component = !inv.versions.length ? 'unknown' : !matches ? 'version-mismatch'
    : !inv.hash ? 'missing' : inv.hash.toLowerCase() === profile.hash ? 'matched' : 'hash-mismatch';
  const lines = inv.endpoints === null ? null : findPairs(inv.endpoints);
  const pairs = lines?.length ?? null;
  return {
    component, pairs,
    checks: [
      { name: 'QQ 音视频组件', ok: component === 'matched', detail: {
        unknown: '请先打开目标 QQ 客户端，再检查一次。',
        'version-mismatch': '版本不符或存在多个版本，需人工核对。',
        missing: '未找到目标 AVSDK 文件。',
        'hash-mismatch': '组件校验值与参考版本不一致，请暂停接入。',
        matched: `${profile.version} · 文件校验通过`,
      }[component] },
      { name: '虚拟音频线路', ok: pairs !== null && pairs >= 2,
        detail: pairs === null ? '无法枚举声音设备，请在系统中核对。'
          : `识别出 ${pairs} 组完整线路${lines?.length?'（'+lines.join('、')+'）':''}。${pairs < 2 ? '需要两组独立线路。' : '收发隔离仍需实测。'}` },
      ...serviceChecks(inv.listeners),
    ],
    callVerified: false,
  };
}

// Fixed local inventory only. No input from the browser is passed to PowerShell.
const inventoryCommand = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$versions = @()
$hash = $null
$roots = @(Get-Process -Name QQ -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -and [IO.Path]::IsPathRooted($_.Path) -and !$_.Path.StartsWith('\\') } |
  ForEach-Object { [IO.Path]::GetDirectoryName($_.Path) } | Sort-Object -Unique)
foreach ($root in $roots) {
  $dirs = @(Get-ChildItem -LiteralPath (Join-Path $root 'versions') -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+-\d+$' })
  $versions += @($dirs | ForEach-Object { $_.Name })
}
if ($roots.Count -eq 1 -and $versions.Count -eq 1 -and $versions[0] -eq '${profile.version}') {
  $dll = Join-Path $dirs[0].FullName 'resources\app\avsdk\AVSDKPlugin.dll'
  if (Test-Path -LiteralPath $dll -PathType Leaf) {
    $hash = (Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash
  }
}
try {
  $audio = @(Get-PnpDevice -Class AudioEndpoint -PresentOnly -ErrorAction Stop |
    Where-Object { $_.Status -eq 'OK' -and $_.FriendlyName -match 'Cable' } |
    ForEach-Object {
      if ($_.InstanceId -match '\{0\.0\.([01])\.') {
        $kind = if ($Matches[1] -eq '0') { 'render' } else { 'capture' }
        @{ direction = $kind; name = $_.FriendlyName }
      }
    })
} catch { $audio = $null }
try {
  $listeners = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
    Where-Object { $_.Port -in @(6110,6111,6120) } |
    ForEach-Object { @{ port = $_.Port; local = ($_.Address.ToString() -eq '127.0.0.1') } })
} catch { $listeners = $null }
@{ versions = $versions; hash = $hash; endpoints = $audio; listeners = $listeners } | ConvertTo-Json -Compress -Depth 4
`;

export async function diagnose(signal: AbortSignal) {
  signal.throwIfAborted();
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('当前诊断仅支持 Windows x64');
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  const home = join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  // Keep the host's environment and PowerShell 7 modules out of the Windows PowerShell child.
  const env = { SystemRoot: root, WINDIR: root, PSModulePath: join(home, 'Modules'),
    TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE };
  try {
    const { stdout } = await promisify(execFile)(join(home, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', inventoryCommand],
      { env, windowsHide: true, signal, timeout: 12000, maxBuffer: 65536 });
    signal.throwIfAborted();
    return assess(JSON.parse(stdout));
  } catch {
    signal.throwIfAborted();
    throw Error('本机检查失败，请核对 PowerShell 和设备查询权限。');
  }
}
