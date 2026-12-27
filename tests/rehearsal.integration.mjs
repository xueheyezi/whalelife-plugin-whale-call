/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {bytes,format,probeFrame} from '../src/pcm.ts';
import {exercise,speechTestFrames} from '../scripts/cable-check.mjs';
import {rehearsal,runConversation} from '../scripts/manual-voice.mjs';
import {pa,until} from './fake-media.mjs';
import {fakeSeed,sample,tts,asr} from './fake-seed.mjs';
import {checkSample} from '../scripts/voice-sample.mjs';

test('合成短句使用本机模拟服务，忽略回复内容，只报告事件结构和帧数',async t=>{
  const fake=await fakeSeed(t);
  const ctrl=new AbortController();
  t.after(()=>ctrl.abort());
  const result=checkSample(fake.options,ctrl.signal);
  await until(()=>fake.times.length>=6,6500);
  fake.send(asr+'completed',{item_id:'private-input',transcript:'private-transcript'});
  fake.send('private-event',{text:'private-text'});
  fake.send(tts+'started',{question_id:'private-q',response_id:'private-r'});
  fake.send(tts+'delta',{delta:sample(5000,960*8)});
  const status=await result;
  assert.equal(status.reason,'decoded');
  assert.equal(status.closed,true);
  assert.ok(status.decoded>=5);
  assert.ok(status.shapes.includes('response.output_audio.delta q=- r=- i=- data=pcm'));
  assert.doesNotMatch(JSON.stringify(status),/private-|小雪鱼/);
  assert.equal(fake.sessions.length,1);
  assert.equal(fake.events('session.close').length,1);
});

test('Windows 离线合成、真实媒体服务和模拟设备完成打断与换句',{timeout:28000},async()=>{
  const {createDaemon}=await import(pathToFileURL(process.env.WHALECALL_MEDIA_MODULE));
  const clips=await Promise.all(['first','next'].map(id=>speechTestFrames(id)));
  const controller=new AbortController();
  const {signal}=controller;
  const routes={bridge:{...format,frameMs:20,maxQueueMs:100,backend:'portaudio',
    inputDevice:pa('CABLE-A Output (VB-Audio Cable A)'),
    outputDevice:pa('CABLE-B Input (VB-Audio Cable B)')}};
  let timer,sequence=0,writes=0,loud=false,cleared=false,opens=0,afterClear=0;
  const backend=new EventEmitter();
  Object.assign(backend,{
    diagnostics:async()=>[],
    async start(){
      opens++;
      timer=setInterval(()=>{
        const data=loud?probeFrame(sequence%20):Buffer.alloc(bytes);
        backend.emit('audio',{...format,sequence:sequence++,timestamp:Date.now(),data});
      },20);
    },
    async stop(){clearInterval(timer)},
    async setMuted(){},
    async write(data,id) {
      writes++;
      if(cleared)afterClear++;
      if(writes===35)loud=true;
      setImmediate(()=>backend.emit('playback',{id,state:'played',playedBytes:bytes}));
      return {id,state:'queued',acceptedBytes:data.length,playedBytes:0};
    },
    async clear(){cleared=true}
  });
  let firstStart=0;
  const conversation={model:rehearsal(clips),run:media=>runConversation(media,signal,state=>{
    if(state.phase==='listening' && !firstStart){firstStart=performance.now();loud=true}
    if(firstStart && !writes && performance.now()-firstStart>520)loud=false;
    if(cleared && loud)loud=false;
    if(afterClear>=Math.ceil(clips[1].length/960) && state.played===state.sent)controller.abort('done');
  })};
  const deadline=setTimeout(()=>controller.abort('timeout'),16000);
  try{
    const stats=await exercise(createDaemon,config=>{
      assert.equal(config,routes.bridge);
      return backend;
    },routes,{manual:true,signal,conversation});
    assert.equal(signal.reason,'done');
    assert.equal(opens,1);
    assert.equal(stats.interruptions,1);
    assert.equal(stats.lastCut.source,'speech');
    assert.ok(Number.isInteger(stats.lastCut.clearMs));
    assert.ok(stats.lastCut.resumeMs>stats.lastCut.clearMs);
    assert.equal(stats.gaps,0);
    assert.ok(stats.clearAckMs!==null);
    assert.equal(afterClear,Math.ceil(clips[1].length/960));
    assert.ok(writes<Math.ceil(clips[0].length/960));
    const count=writes;
    await wait(100);
    assert.equal(writes,count);
    console.log('离线模拟指标',JSON.stringify({sent:stats.sent,played:stats.played,interruptions:stats.interruptions,
      clearAckMs:stats.clearAckMs,lastCut:stats.lastCut,secondFrames:afterClear,gaps:stats.gaps}));
  } finally {
    clearTimeout(deadline);
    controller.abort();
    clearInterval(timer);
  }
});
