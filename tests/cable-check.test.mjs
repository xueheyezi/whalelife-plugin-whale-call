/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cables,assessWindow,receiveProbe} from '../scripts/cable-check.mjs';
import {pa} from './fake-media.mjs';
import {probeFrame,rmsDb} from '../src/pcm.ts';

function mockDevices(){
  return ['A','B'].flatMap(letter=>['Output','Input'].map(side=>{
    const name='CABLE-'+letter+' '+side+' (VB-Audio Cable '+letter+')';
    return {id:pa(name),hostApi:'Windows WASAPI',name,backend:'portaudio',sampleRate:48000,
      channels:2,direction:side==='Output'?'input':'output'};
  }));
}

test('离线检测限定 A 收 B 发，对端反向，不允许重名、错方向、其他声卡或采样率',()=>{
  const devices=mockDevices(),[a,b,c,d]=devices;
  const {bridge,peer}=cables(devices);
  assert.deepEqual([bridge.inputDevice,bridge.outputDevice,peer.inputDevice,peer.outputDevice],
    [a.id,d.id,c.id,b.id]);
  for(const alternate of [[],[a,a],[{...a,direction:'output'}],[{...a,sampleRate:44100}],
      [{...a,name:'麦克风'}],[{...a,id:'default'}],[{...a,hostApi:'MME'}],[{...a,channels:0}]]) {
    assert.throws(()=>cables([...alternate,b,c,d]));
  }
});

test('有帧但无信号和没有帧分别拒绝，隔离检测能发现串音，两路探针不同',()=>{
  const quiet=Array.from({length:38},(_,i)=>({ms:i*20,db:-90}));
  assert.ok(assessWindow(quiet,false).ok);
  assert.equal(assessWindow([],false).ok,false);
  assert.equal(assessWindow(quiet,true).ok,false);
  const pulse=quiet.map((frame,i)=>i<20?{ms:frame.ms,db:rmsDb(receiveProbe(i))}:frame);
  assert.equal(assessWindow(pulse,false).ok,false);
  assert.ok(assessWindow(pulse,true).ok);
  assert.notDeepEqual(receiveProbe(2),probeFrame(2));
});
