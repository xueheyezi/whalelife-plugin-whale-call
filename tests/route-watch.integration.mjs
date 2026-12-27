/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {PassThrough} from 'node:stream';
import {watchRoutes} from '../scripts/manual-voice.mjs';

// Run explicitly on the A/B lab PC. Read endpoint state only. An absent QQ
// executable guarantees the first sample exits the production polling loop.
test('真实端点查询能在监视超时前连续返回，不打开音频或连接模型',
  {skip:process.platform!=='win32',timeout:15000},async t=>{
  const command=`
    $ErrorActionPreference='Stop'
    $env:WHALECALL_QQ_EXE=Join-Path (Get-Location) 'tests/absent/QQ.exe'
    . ./scripts/qq-routes.ps1 -Watch
    1..4 | ForEach-Object {
      Start-Sleep -Milliseconds 160
      [Console]::WriteLine((Get-WhaleCallRoutes | ConvertTo-Json -Compress))
    }
  `;
  const ps=spawn('pwsh.exe',['-NoProfile','-NonInteractive','-Command',command],
    {windowsHide:true,stdio:['ignore','pipe','ignore']});
  const pipe=new PassThrough(),controller=new AbortController();
  t.after(()=>{controller.abort('done');ps.kill();pipe.destroy()});
  const monitored=watchRoutes(pipe,controller).catch(()=>{});
  const lines=createInterface({input:ps.stdout,crlfDelay:Infinity});
  let samples=0,previous=0,maxGap=0;
  for await(const line of lines){
    const state=JSON.parse(line);
    assert.equal(state.speaker,'idle');
    assert.equal(state.mic,'idle');
    assert.equal(state.stable,false);
    assert.equal(controller.signal.aborted,false,'监测中断 '+controller.signal.reason);
    const now=performance.now();
    if(previous)maxGap=Math.max(maxGap,now-previous);
    previous=now;
    // Replay a healthy route only to the in-memory watchdog, at actual polling speed.
    pipe.write(JSON.stringify({speaker:'ready',mic:'ready',otherCapture:false,otherPlayback:false,stable:true})+'\n');
    samples++;
  }
  await monitored;
  assert.equal(samples,5);
  assert.ok(maxGap<1200);
  t.diagnostic('连续采样最大间隔 '+Math.ceil(maxGap)+' ms');
});
