/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cables,assessWindow,receiveProbe,manualProbe} from '../scripts/cable-check.mjs';
import {fakeMedia,pa,until} from './fake-media.mjs';
import {Media} from '../src/media.ts';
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

test('手动实测只在两端都有持续信号时发两声，逐次等本机播放完成',async()=>{
  const frames=Array.from({length:30},(_,i)=>({ms:i*20,db:i<18?-29:-90}));
  const silent=frames.map(f=>({...f,db:-90}));
  const clock=()=>{let time=0;return {now:()=>time,wait:async ms=>{time+=ms}}};
  let sent=0,played=0;
  const media={status:()=>({phase:'ready',sent,played,gaps:0,testing:false}),
    testTone(){ if(sent!==played) throw Error('overlap');sent+=20;played=sent;return true }};
  for(const [raw,clean] of [[silent,frames],[frames,silent],[[],[]],[frames.slice(0,2),frames]]){
    await assert.rejects(manualProbe(media,raw,clean,clock()),/未收到/);
    assert.equal(sent,0);
  }
  const stats=await manualProbe(media,frames,frames,clock());
  assert.equal(stats.played,40);
  assert.equal(stats.receivedSignalMs,360);
  assert.equal(sent,40);
  sent=played=0;
  media.testTone=()=>{sent+=20;return true};
  await assert.rejects(manualProbe(media,frames,frames,clock()),/回执/);
  assert.equal(sent,20);
  media.status=()=>({phase:'offline'});
  await assert.rejects(manualProbe(media,frames,frames,clock()),/中断/);
  assert.equal(sent,20);
});

test('语音测试预留停顿，等待每一帧并在退出时停止，不补播旧内容',async()=>{
  const signal=Array.from({length:30},()=>({db:-29}));
  const speech=Array.from({length:8},(_,i)=>probeFrame(i));
  let time=0,ready=true,attempts=0;
  const writes=[];
  const clock={now:()=>time,wait:async ms=>{time+=ms}};
  const media={
    status:()=>({phase:ready?'ready':'offline',sent:writes.length,played:writes.length,gaps:0}),
    write:pcm=>{
      if(++attempts===1) return false;
      writes.push({time,pcm});
      return true;
    }
  };
  const result=await manualProbe(media,signal,signal,clock,speech);
  assert.equal(result.played,speech.length);
  assert.ok(writes[0].time>=1350);
  assert.deepEqual(writes.map(w=>w.pcm),speech);
  assert.equal(writes.at(-1).time,1350+7*20);
  writes.length=0;
  clock.wait=async ms=>{time+=ms;ready=false};
  await assert.rejects(manualProbe(media,signal,signal,clock,speech),/中断/);
  assert.equal(writes.length,0);
});

test('手动通话用真实媒体引擎发送两次短扫频，不转发对方声音',{timeout:8000},async t=>{
  const f=await fakeMedia(t);
  const raw=[],clean=[];
  const media=new Media(f.config,f.account.selfId,f.call.targetId,pcm=>clean.push({db:rmsDb(pcm)}));
  media.sync(f.target);
  t.after(()=>media.close());
  await until(()=>f.opened()>0);
  const ticker=setInterval(()=>{
    const data=receiveProbe(raw.length%20);
    f.capture({data});
    raw.push({db:rmsDb(data)});
  },20);
  try {
    await until(()=>media.status().phase==='ready');
    const result=await manualProbe(media,raw,clean);
    assert.equal(result.played,40);
    assert.equal(f.writes.length,40);
    for (const [i,write] of f.writes.entries()) assert.deepEqual(write.data,probeFrame(i%20));
  } finally {
    clearInterval(ticker);
  }
});
