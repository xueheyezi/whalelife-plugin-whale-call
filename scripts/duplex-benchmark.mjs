/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {fakeMedia,until} from '../tests/fake-media.mjs';
import {Media} from '../src/media.ts';
import {probeFrame,frameMs} from '../src/pcm.ts';

const cleanup=[];
const frames=3000;
const f=await fakeMedia({after:fn=>cleanup.push(fn)});
const measured=[], arrival=[];
const audio=new Media(f.config,f.account.selfId,f.call.targetId,()=>{
  if(arrival.length>0) measured.push(performance.now()-arrival.shift());
});
try {
  audio.sync(f.target);
  await until(()=>f.opened()>0);
  await until(()=>{
    if(audio.status().phase==='ready') return true;
    f.capture();
    return false;
  });
  await delay(80);
  const start=performance.now();
  let maxQueueMs=0;
  for(let i=0;i<frames;i++){
    const due=start+i*frameMs;
    if(due>performance.now()) await delay(Math.max(1,due-performance.now()));
    const input=probeFrame(i%20);
    arrival.push(performance.now());
    f.capture({data:input});
    assert.equal(audio.write(probeFrame((i+5)%20)),true);
    maxQueueMs=Math.max(maxQueueMs,audio.status().pendingMs);
  }
  await until(()=>audio.status().played===frames && measured.length===frames);
  measured.sort((a,b)=>a-b);
  console.log({durationMs:Math.round(performance.now()-start),inputFrames:measured.length,
    playedFrames:audio.status().played,gaps:audio.status().gaps,maxQueueMs,
    medianMs:+measured[frames/2].toFixed(3),p95Ms:+measured[Math.floor(frames*.95)].toFixed(3)});
  assert.equal(audio.status().gaps,0);
  assert.equal(f.writes.length,frames);
  assert.equal(audio.status().pendingMs,0);
} finally {
  audio.close();
  for(const fn of cleanup.reverse()) await fn();
}
