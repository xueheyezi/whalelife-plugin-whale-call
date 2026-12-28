/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {LocalSpeech} from '../src/local-speech.ts';
import {bytes} from '../src/pcm.ts';

const silence=Buffer.alloc(bytes);
const dbfs=db=>32768*10**(db/20);
function normalized(values,rms) {
  const mean=values.reduce((a,b)=>a+b,0)/values.length;
  const current=Math.sqrt(values.reduce((a,b)=>a+(b-mean)**2,0)/values.length);
  const pcm=Buffer.alloc(bytes);
  for(let i=0;i<values.length;i++)
    pcm.writeInt16LE(Math.max(-32768,Math.min(32767,Math.round((values[i]-mean)*rms/current))),2*i);
  return pcm;
}
// Non-linguistic harmonic complexes with a changing fundamental and spectral
// envelope, not recordings, real Mandarin, a TTS service or a fitted waveform.
function voiced(db,hz,shape=0) {
  const values=Float64Array.from({length:bytes/2},(_,i)=>{
    const t=2*Math.PI*hz*i/48000;
    return Math.sin(t)+(.42+.16*shape)*Math.sin(2*t+.2)+(.26-.07*shape)*Math.sin(3*t+1)+
      .29*Math.sin(4*t)+(.10+.08*shape)*Math.sin(7*t+.7);
  });
  return normalized(values,dbfs(db));
}
function tone(db,hz) {
  return normalized(Float64Array.from({length:bytes/2},(_,i)=>Math.sin(2*Math.PI*hz*i/48000)),dbfs(db));
}
function noise(db,seed=1,filter=0) {
  let y=0;
  return normalized(Float64Array.from({length:bytes/2},()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return y=filter*y+(seed/2**32-.5);
  }),dbfs(db));
}
function scale(pcm,gain) {
  if (gain===1)return pcm;
  const result=Buffer.alloc(pcm.length);
  for(let i=0;i<pcm.length;i+=2)result.writeInt16LE(Math.round(pcm.readInt16LE(i)*gain),i);
  return result;
}
function fixture({renderDb=-14,backgroundDb=-64}={}) {
  const gate=new LocalSpeech();let time=0,owner=1,index=0;
  gate.reply(owner);
  const previous=[];
  function step(capture) {
    time+=20;
    const base=voiced(renderDb,530+50*Math.sin(index*.6),Math.sin(index*.4));
    const gain=gate.target(owner,time);
    const written=scale(base,gain);
    gate.sent(owner,written,time,gain);
    previous.push(written);
    const data=typeof capture==='function'?capture(previous,index):capture;
    gate.capture(data,time,true);index++;
    return gain;
  }
  for(let i=0;i<35;i++)step(noise(backgroundDb,i+3,.35));
  return {gate,step,now:()=>time,next:()=>gate.reply(++owner),
    target:()=>gate.target(owner,time),advance:ms=>{time+=ms;return gate.target(owner,time)}};
}

const contours=[
  [-55,-47,-45,-39,-37,-34,-37,-42,-46,-48,-50,-44,-43,-39,-43,-46,-51,-62,-55,-49],
  [-48,-43,-39,-40,-43,-48,-55,-59,-50,-44,-40,-41,-46,-50,-55,-50,-42,-45,-54,-58],
  [-58,-50,-43,-39,-38,-45,-53,-52,-46,-41,-42,-47,-55,-61,-55,-45,-40,-42,-48,-55]
];
test('不同合成语音包络、远端音量和低声：短暂停顿及弱音节不抢先恢复旧回复',t=>{
  const results=[];
  for(const [j,contour] of contours.entries()) for(const attenuation of [0,7]) {
    const f=fixture({renderDb:-10-j*5,backgroundDb:attenuation?-67:-60});
    const began=f.now();let ducked;
    const gains=contour.map((db,i)=>{
      const gain=f.step(voiced(db-attenuation,195+65*Math.sin(i*.31+j),Math.cos(i*.4)));
      if(gain<.25 && ducked===undefined)ducked=f.now()-began;
      return gain;
    });
    assert.ok(ducked!==undefined && ducked<=(attenuation?120:100),
      JSON.stringify({j,attenuation,ducked,gains}));
    assert.ok(gains.at(-1)<.25,JSON.stringify({j,attenuation,gains}));
    f.gate.started(f.now(),true);
    assert.ok(Number.isInteger(f.gate.status().localAsrMs));
    const held=f.target();
    assert.ok(held<.25);
    // Semantic recovery can release immediately, even while the peer speaks.
    f.gate.release(true);
    assert.equal(f.target(),1);
    for(let k=0;k<8;k++)assert.equal(f.step(voiced(-37,240)),1);
    results.push({contour:j+1,attenuation,firstDuckedWriteMs:ducked,gainAt400Ms:gains.at(-1)});
  }
  t.diagnostic(JSON.stringify(results));
});

test('学习不同噪声地板：不因连续微弱底噪、带颜色的噪声或两帧突发而压低',()=>{
  for(const backgroundDb of [-61,-48,-39]) {
    const f=fixture({backgroundDb});
    for(let i=0;i<80;i++) assert.equal(f.step(noise(backgroundDb+2*Math.sin(i*.2),100+i,.75)),1);
    for(let i=0;i<2;i++)assert.equal(f.step(voiced(-22,210)),1);
    for(let i=0;i<20;i++)assert.equal(f.step(noise(backgroundDb,300+i)),1);
    // Sufficient signal above the learned floor is still detected.
    for(let i=0;i<6;i++)f.step(voiced(backgroundDb+20,180+i*4));
    assert.ok(f.target()<.25);
  }
});

test('数帧延迟的残余回声及强衰减副本不可触发；不同音色低声仍可启动',()=>{
  const f=fixture({renderDb:-12,backgroundDb:-68});
  for(let i=0;i<50;i++) {
    const gain=f.step((written,index)=>scale(written[Math.max(0,index-3-i%4)],i%2?.38:.035));
    assert.equal(gain,1);
  }
  for(let i=0;i<6;i++)f.step(voiced(-49+i/2,165+i*8));
  assert.ok(f.target()<.25);
});

test('无识别时最多保留短尾；采集停顿、长误判和新回复不能继承增益',()=>{
  const f=fixture();
  for(let i=0;i<8;i++)f.step(voiced(-35,220+i));
  assert.ok(f.target()<.05);
  for(let i=0;i<5;i++)assert.ok(f.step(silence)<.25);
  for(let i=0;i<4;i++)f.step(silence);
  assert.equal(f.target(),1);
  for(let i=0;i<8;i++)f.step(voiced(-31,250+i));
  assert.ok(f.target()<.05);
  assert.equal(f.advance(150),1);
  for(let i=0;i<90;i++)f.step(voiced(-31,260));
  assert.equal(f.target(),1); // bounded + inhibited until a quiet gap
  for(let i=0;i<9;i++)f.step(silence);
  for(let i=0;i<8;i++)f.step(voiced(-31,250));
  assert.ok(f.target()<.05);
  f.next();assert.equal(f.target(),1);
  for(let i=0;i<10;i++)assert.equal(f.step(voiced(-31,250)),1);
});

test('微弱窄带背景在底噪之下；静音渲染下的明显近端仍可确认压低但不伪记送出',()=>{
  const hum=fixture({backgroundDb:-68,renderDb:-18});
  for(let i=0;i<50;i++) assert.equal(hum.step(tone(-39,50+i%2*10)),1);
  const f=fixture({backgroundDb:-48,renderDb:-18});
  for(let i=0;i<20;i++) assert.equal(f.step(tone(-55,95)),1);
  const g=new LocalSpeech();g.reply(1);
  for(let i=1;i<=6;i++){
    const now=i*20;g.sent(1,silence,now,1);g.capture(voiced(-31,210),now,true);
  }
  assert.ok(g.target(1,120)<.25);
  assert.equal(g.status().localDuckMs,null);
});

test('连续高可信声更早进入深降音；150 ms 句中间隔不突然反弹，无收音仍按原上限恢复',t=>{
  const f=fixture(),gains=[];
  for(let i=0;i<6;i++) gains.push(f.step(voiced(-38,185+i*6)));
  assert.ok(gains.slice(0,3).every(g=>g===1));
  assert.ok(gains[3]<=.065 && gains[4]<=.02);
  for(let i=0;i<7;i++)assert.ok(f.step(silence)<=.02);
  assert.ok(f.step(voiced(-44,220))<=.02);  // speech resumes after 140–160 ms
  for(let i=0;i<9;i++)f.step(silence);
  assert.equal(f.target(),1);
  t.diagnostic(JSON.stringify({firstFourGains:gains.slice(0,4),deepGainAt100ms:gains[4]}));
});

test('轻声连续但不足强门槛可确认；相似回声混合不足以确认时不靠放宽回声规则',()=>{
  const g=new LocalSpeech();g.reply(1);
  const render=voiced(-10,600),quiet=voiced(-51.4,184); // RMS ~88: between keep and enter
  for(let i=1;i<=5;i++){g.sent(1,render,i*20,1);g.capture(quiet,i*20,true);
    if(i<=4)assert.equal(g.target(1,i*20),1);}
  assert.ok(g.target(1,100)<.25);
  const other=fixture();
  for(let i=0;i<22;i++)assert.equal(other.step((w,k)=>scale(w[Math.max(0,k-3)],.4)),1);
});

test('六组近端弱音叠加延迟远端残响，连续插话与短语停顿分别计数',t=>{
  let picked=0,held=0;
  for(const nearDb of [-51,-45])for(const lag of [2,4,6]) {
    const f=fixture({renderDb:-14,backgroundDb:-68});
    const gains=[];
    for(let i=0;i<18;i++) gains.push(f.step((written,k)=>{
      const far=written[k-lag],clean=voiced(nearDb+3*Math.sin(i*.65),175+7*Math.sin(i*.9),Math.cos(i*.7));
      for(let j=0;j<clean.length;j+=2)clean.writeInt16LE(Math.round(clean.readInt16LE(j)+.012*far.readInt16LE(j)),j);
      return clean;
    }));
    if(gains.some(g=>g<.25))picked++;
    const pause=Array.from({length:7},()=>f.step((w,k)=>scale(w[k-lag],.012)));
    if(pause.every(g=>g<.25))held++;
    for(let i=0;i<10;i++)f.step(silence);
    assert.equal(f.target(),1);
  }
  t.diagnostic(JSON.stringify({syntheticMixtures:6,detected:picked,heldThrough140ms:held}));
  assert.equal(picked,6);assert.equal(held,6);
});
