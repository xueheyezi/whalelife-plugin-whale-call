/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {Media} from '../src/media.ts';
import {defaults} from '../src/delivery.ts';
import {frameMs,probeFrame} from '../src/pcm.ts';
import {fakeMedia,until} from '../tests/fake-media.mjs';
import {fakeSeed,sample,asr} from '../tests/fake-seed.mjs';

// Exercise both WebSocket hops. Measure at the simulated transport boundaries,
// never at the next polling tick. No device, inference or WAN delay is simulated.
const cleanup=[];
const t={after:fn=>cleanup.push(fn)};
const writes=[],clears=[],captured=[];
const bridge=await fakeMedia(t,{onWrite:at=>writes.push(at),onClear:at=>clears.push(at)});
const model=await fakeSeed(t);
const balanced=process.argv.includes('--balanced');
if (balanced) model.options.delivery={...defaults,interruption:'balanced'};
const media=new Media(bridge.config,bridge.account.selfId,bridge.call.targetId,undefined,model.options);
const first=[],stop=[];
const rounds=100;
function summary(times) {
  const sorted=times.toSorted((a,b)=>a-b);
  const ms=n=>+n.toFixed(3);
  return {samples:times.length,medianMs:ms(sorted[Math.floor(times.length/2)]),
    p95Ms:ms(sorted[Math.ceil(times.length*.95)-1]),maxMs:ms(sorted.at(-1))};
}

let timer,remembered=0;
try {
  media.sync(bridge.target);
  await until(()=>{
    if(media.status().phase==='ready') return true;
    bridge.capture();
    return false;
  });
  assert.ok(media.startVoice({instructions:'离线合成测试',remember:()=>{remembered++;}}));
  await until(()=>media.status().voice.phase==='listening');
  const started=performance.now();
  const tick=()=>{
    const data=probeFrame(captured.length%20);
    captured.push(performance.now());
    bridge.capture({data});
    timer=setTimeout(tick,Math.max(1,started+captured.length*frameMs-performance.now()));
  };
  tick();
  await until(()=>model.times.length>=2);
  model.send(asr+'started',{item_id:'i1'});
  for(let turn=1;turn<=rounds;turn++) {
    const before=writes.length;
    const sign=turn%2?1:-1;
    const delta=sample(sign*4000,1920);
    model.send(asr+'completed',{item_id:'i'+turn,transcript:'我们去散步吧'});
    model.send('response.output_text.done',{question_id:'q'+turn,response_id:'r'+turn,text:'一起去公园吧'});
    model.output('started',turn,{response_id:''});
    const sent=performance.now();
    model.output('delta',turn,{delta});
    await until(()=>writes.length>before);
    first.push(writes[before]-sent);
    if (balanced) {
      const item_id='back'+turn;
      model.send(asr+'started',{item_id});
      model.send(asr+'delta',{item_id,delta:'嗯'});
      model.send(asr+'completed',{item_id,transcript:'嗯嗯'});
    }
    model.output('delta',turn,{delta});
    await until(()=>writes.length>=before+2);
    const cut=performance.now();
    model.send(asr+'started',{item_id:'i'+(turn+1)});
    // No artificial ASR delay: this measures handling of immediately available evidence.
    if (balanced) model.send(asr+'delta',{item_id:'i'+(turn+1),delta:'等一下'});
    await until(()=>clears.length===turn && model.events('response.cancel').length===turn);
    stop.push(clears[turn-1]-cut);
    assert.ok(bridge.writes.slice(before).every(w=>sign*w.data.readInt16LE(160)>3500));
    model.send('response.canceled');
    model.output('delta',turn,{delta});
    model.output('done',turn);
    await until(()=>media.status().voice.phase==='listening');
  }
  clearTimeout(timer);
  await until(()=>model.times.length+media.status().voice.dropped===captured.length);
  const state=media.status();
  assert.equal(state.voice.interruptions,rounds);
  if (balanced) assert.equal(state.voice.acknowledgments,rounds);
  assert.equal(remembered,0);
  assert.equal(state.voice.bufferedMs,0);
  assert.equal(state.gaps,0);
  const upload=model.times.map((time,i)=>time-captured[i]);
  console.log(JSON.stringify({
    durationMs:Math.round(performance.now()-started),rounds,uploaded:state.voice.uploaded,
    mode:state.voice.delivery.interruption,acknowledgments:state.voice.acknowledgments??0,
    dropped:state.voice.dropped,played:state.played,remembered,
    captureToModel:state.voice.dropped ? null : summary(upload),
    first40msChunkToWrite:summary(first),speechStartedToClear:summary(stop),
  },null,2));
  assert.equal(state.voice.dropped,0);
  media.stopVoice();
  await until(()=>model.events('session.close').length===1);
} finally {
  clearTimeout(timer);
  media.close();
  for(const fn of cleanup.reverse()) await fn();
}
