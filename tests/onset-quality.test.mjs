/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {LocalSpeech} from '../src/local-speech.ts';
import {Speaker} from '../src/resample.ts';
import {ReplyStart} from '../src/reply-start.ts';
import {bytes} from '../src/pcm.ts';
const silence=Buffer.alloc(bytes);
const scale=(pcm,gain)=>{
  const result=Buffer.alloc(pcm.length);
  for(let i=0;i<pcm.length;i+=2)result.writeInt16LE(Math.round(pcm.readInt16LE(i)*gain),i);
  return result;
};
const render=Buffer.alloc(bytes);
for(let i=0;i<bytes;i+=2)render.writeInt16LE(4800,i);

// Deterministic non-linguistic signals only. A strongly modulated, noisy
// high-band burst represents unvoiced attack texture, not recorded speech.
function frame(fn) {
  const p=Buffer.alloc(bytes);
  for(let i=0;i<bytes/2;i++)p.writeInt16LE(Math.round(fn(i)),2*i);
  return p;
}
const vowel=(amp,hz=233)=>frame(i=>amp*(Math.sin(2*Math.PI*hz*i/48000)+.25*Math.sin(4*Math.PI*hz*i/48000+.7)));
function fricative(seed,amp,fall=false) {
  return frame(i=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const envelope=.18+.82*(fall?1-i/960:i/960);
    return amp*envelope*(Math.sin(2*Math.PI*(5390*i/48000+45*(i/48000)**2))+.16*(seed/2**32-.5));
  });
}
function noise(seed,amp) {
  return frame(()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return amp*(seed/2**32-.5);
  });
}
function fixture(reference=render) {
  const gate=new LocalSpeech();gate.reply(1);let now=0;
  function step(pcm) {
    now+=20;
    const gain=gate.target(1,now);
    gate.sent(1,scale(reference,gain),now,gain);
    return {gain,observation:gate.capture(pcm,now,true)};
  }
  for(let i=0;i<30;i++)step(silence);
  return {gate,step,now:()=>now};
}
test('two weak periodic frames and a rising vowel qualify a frame earlier, without lowering the weak-only gate',t=>{
  const f=fixture(),weak=vowel(65),strong=vowel(260);
  const start=f.now(),gains=[weak,weak,strong,strong,strong].map(p=>f.step(p).gain);
  assert.deepEqual(gains.slice(0,3),[1,1,1]);
  assert.ok(gains[3]<.25);
  assert.equal(f.gate.status().localDuckMs,80); // measured from this known first input
  f.gate.started(f.now(),true);assert.equal(f.gate.status().localAsrMs,f.now()-start);
  f.gate.finished();assert.equal(f.step(strong).gain,1);
  for(let i=0;i<6;i++)assert.equal(f.step(strong).gain,1);
  const only=fixture();
  for(let i=0;i<4;i++){assert.equal(only.step(weak).gain,1);assert.equal(only.gate.target(1,only.now()),1);}
  t.diagnostic(JSON.stringify({firstDuckedWriteMs:(gains.findIndex(g=>g<.25)+1)*20}));
});

test('two shaped high-band attacks need a confirming periodic vowel; first write is earlier than three vowel frames',t=>{
  const a=fricative(7,900),b=fricative(11,850,true),v=vowel(920);
  const f=fixture();
  const x=f.step(a),y=f.step(b);
  assert.deepEqual([x.gain,x.observation,y.gain,y.observation],[1,'unknown',1,'unknown']);
  assert.equal(f.step(v).gain,1);assert.ok(f.step(v).gain<.25);
  f.gate.started(f.now(),true);
  assert.deepEqual(f.gate.status(),{localDuckMs:null,localAsrMs:null});
  for(let i=0;i<4;i++)f.step(v);
  assert.deepEqual(f.gate.status(),{localDuckMs:null,localAsrMs:null});
  for(let i=0;i<7;i++)assert.ok(f.step(silence).gain<.25);
  assert.ok(f.step(v).gain<.25);
  for(let i=0;i<9;i++)f.step(silence);
  assert.equal(f.gate.target(1,f.now()),1);
  t.diagnostic(JSON.stringify({framesToDuckedWrite:4,firstDuckedWriteMs:80}));
});

test('nonperiodic runs, two-frame bursts, unpaired weak attacks, mains and delayed residual echo do not enter alone',()=>{
  const cases=[
    Array.from({length:20},(_,i)=>fricative(i+1,800,i%2===0)),
    [fricative(4,1300),fricative(7,1300,true),...Array(8).fill(silence)],
    [vowel(2000),vowel(2300),...Array(8).fill(silence)],
    [vowel(65),vowel(65),silence,vowel(420),silence,...Array(8).fill(silence)],
    Array.from({length:20},(_,i)=>noise(i+1,1500)),
    Array.from({length:20},()=>vowel(1400,50)),
  ];
  for(const frames of cases){
    const f=fixture();
    for(const p of frames)assert.equal(f.step(p).gain,1);
    assert.equal(f.gate.target(1,f.now()),1);
  }
  // Keep the old high-band render signature across an ownership change:
  // delayed attenuated copies must not become a fresh consonant onset.
  const far=fricative(4,10000),g=fixture(far);
  for(let i=0;i<4;i++)g.step(scale(far,.25));
  g.gate.reply(2);
  for(let i=1;i<=8;i++) {
    const now=g.now()+20*i;g.gate.sent(2,far,now,1);
    g.gate.capture(scale(far,.25),now,true);
    assert.equal(g.gate.target(2,now),1);
  }
});

const signal=(hz,phase,count,amp)=>{const p=Buffer.alloc(count*2);for(let i=0;i<count;i++)p.writeInt16LE(Math.round(amp*Math.sin(2*Math.PI*hz*i/24000+phase)),i*2);return p;};
const clips=p=>{let n=0;for(let i=0;i<p.length;i+=2)if(Math.abs(p.readInt16LE(i))>=32767)n++;return n;};
function legacyFirst(raw){
  const p=raw.subarray(0,960),wing=Buffer.alloc(48),last=p.readInt16LE(958);
  for(let i=0;i<24;i++)wing.writeInt16LE(Math.min(32767,Math.max(-32768,2*last-p.readInt16LE(956-2*i))),i*2);
  return new Speaker().push(Buffer.concat([p,wing]))[0];
}
test('10.2 kHz high-band start: phase sweep, exact interior and no newly clipped boundary',t=>{
  let before=0,after=0,normal=0,peak=0,errBefore=0,errAfter=0;
  for(let i=0;i<120;i++) {
    const raw=signal(10200,2*Math.PI*i/120,480*3+17,20000),s=new Speaker(),p=raw.subarray(0,960);
    const legacy=legacyFirst(raw),reference=new Speaker().push(raw,true),fast=s.first(p);
    before+=clips(legacy);after+=clips(fast);normal+=clips(reference[0]);
    assert.deepEqual(fast.subarray(0,1824),reference[0].subarray(0,1824));
    assert.deepEqual(s.push(raw.subarray(960),true),reference.slice(1));
    for(let j=1824;j<1920;j+=2) {
      peak=Math.max(peak,Math.abs(fast.readInt16LE(j)));
      errBefore+=(legacy.readInt16LE(j)-reference[0].readInt16LE(j))**2;
      errAfter+=(fast.readInt16LE(j)-reference[0].readInt16LE(j))**2;
    }
    const a=[],b=[],whole=new ReplyStart(),fragmented=new ReplyStart();
    whole.push(raw,true,f=>a.push(...f));
    fragmented.push(p,false,f=>b.push(...f));assert.equal(b.length,1);
    fragmented.push(raw.subarray(960),true,f=>b.push(...f));assert.deepEqual(a,b);
  }
  t.diagnostic(JSON.stringify({phases:120,normalClips:normal,oldEdgeClips:before,newEdgeClips:after,
    maxNewEdgeSample:peak,oldEdgeRmsError:Math.round(Math.sqrt(errBefore/(48*120))),
    newEdgeRmsError:Math.round(Math.sqrt(errAfter/(48*120)))}));
  assert.ok(before>normal);assert.equal(after,normal);assert.ok(errAfter<errBefore);
});
