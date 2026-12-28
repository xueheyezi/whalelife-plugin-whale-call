/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Realtime} from '../src/realtime.ts';
import {LocalSpeech} from '../src/local-speech.ts';
import {defaults} from '../src/delivery.ts';
import {Microphone} from '../src/resample.ts';
import {bytes} from '../src/pcm.ts';
import {asr,tts,sample} from './fake-seed.mjs';

const wave=(hz=310,level=5200)=>{
  const pcm=Buffer.alloc(bytes);
  for(let i=0;i<bytes/2;i++) pcm.writeInt16LE(Math.round(level*Math.sin(2*Math.PI*i*hz/48000)),i*2);
  return pcm;
};
const near=wave(), silence=Buffer.alloc(bytes);
const level=pcm=>Math.abs(pcm.readInt16LE(960));

// All IO is synchronous in-memory. Advance the monotonic audio clock and its
// timers together; no sleep, real socket, microphone, device or model needed.
function fixture(t,interruption='balanced') {
  let now=1000,clearCount=0,blocked=false,clearAck;
  const timers=new Map(),wire=[],writes=[],rejects=[];
  t.mock.method(performance,'now',()=>now);
  t.mock.method(globalThis,'setTimeout',(f,ms)=>{
    const token={unref:()=>{}};
    timers.set(token,{f,at:now+Math.max(1,ms)});return token;
  });
  t.mock.method(globalThis,'clearTimeout',token=>timers.delete(token));
  const at=end=>{
    assert.ok(end>=now);
    while(true) {
      const entry=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
      if (!entry || entry[1].at>end) break;
      const [key,job]=entry;timers.delete(key);now=job.at;job.f();
    }
    now=end;
  };
  const socket=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,
    send:s=>wire.push(JSON.parse(s)),close(){this.readyState=3;this.emit('close')},terminate(){this.close()}});
  const msg=(type,fields={})=>socket.emit('message',Buffer.from(JSON.stringify({type,...fields})),false);
  const voice=new Realtime({open:()=>socket,voice:'fixture',delivery:{...defaults,interruption}},{
    write:(pcm,ack)=>{
      if (blocked) {rejects.push({at:now,pcm});return false;}
      writes.push({at:now,pcm,ack});return true;
    },clear:cb=>{clearCount++;clearAck=cb;return true;},pending:()=>0,
  });
  const start=()=>{voice.start();socket.emit('open');msg('session.created')};
  const output=(n,count=60,value=6000)=>{
    msg(tts+'started',{response_id:'r'+n,question_id:'q'+n});
    msg(tts+'delta',{delta:sample(value,count*960)});
  };
  const input=(type,item='item-1',text='')=>msg(asr+type,{item_id:item,delta:text,transcript:text});
  return {now:()=>now,at,msg,input,output,start,voice,writes,rejects,wire,clearCount:()=>clearCount,
    ackClear:()=>clearAck?.(),block:b=>{blocked=b},status:()=>voice.status()};
}

test('识别通知晚 400 ms：旧回复先平滑降到 25% 以下并继续减弱；上行逐样本不变',t=>{
  const f=fixture(t);f.start();f.output(1);
  const convert=new Microphone(),expected=[];
  for(let elapsed=20;elapsed<=400;elapsed+=20) {
    f.at(1000+elapsed);f.voice.capture(near);
    expected.push(convert.convert(near).toString('base64'));
  }
  const low=f.writes.find(w=>level(w.pcm)<1500);
  assert.ok(low && low.at-1000>=60 && low.at-1000<=100);
  assert.ok(low.pcm.readInt16LE(0)>5000 && low.pcm.readInt16LE(480)<1500);
  assert.ok(level(f.writes.at(-1).pcm)<300);
  assert.deepEqual(f.wire.filter(e=>e.type==='input_audio_buffer.append').map(e=>e.audio),expected);
  assert.equal(f.status().localDuckMs,low.at-1000);
  assert.equal(f.status().localAsrMs,null);
  assert.equal(f.clearCount(),0);
  assert.equal(f.wire.some(e=>e.type==='response.cancel'),false);
  assert.equal(f.status().evaluating,false);
  f.input('started');
  assert.equal(f.status().localAsrMs,400);
  assert.equal(f.status().localDiag.nullReason,'ok');
  assert.equal(f.status().localDiag.frames,20);
  assert.equal(f.status().localDiag.activations,1);
  assert.ok(f.status().localDiag.duckedFrames>0);
  assert.ok(!Object.hasOwn(JSON.parse(JSON.stringify(f.status())),'localDiag'));
  t.diagnostic(JSON.stringify({onsetToDuckedWriteMs:f.status().localDuckMs,onsetToAsrMs:400,
    firstDuckedSettledGain:level(low.pcm)/6000,sustainedGain:level(f.writes.at(-1).pcm)/6000}));
  f.input('delta','item-1','嗯');f.input('completed','item-1','嗯嗯');
  f.at(1420);
  assert.ok(level(f.writes.at(-1).pcm)>5500);
  assert.equal(f.status().acknowledgments,1);assert.equal(f.clearCount(),0);
  // The same uninterrupted sound cannot immediately re-duck the recovered reply.
  for(let elapsed=440;elapsed<=600;elapsed+=20) {f.at(1000+elapsed);f.voice.capture(near);}
  assert.ok(level(f.writes.at(-1).pcm)>5500);
});

test('瞬态、宽带噪声、残余回声和底噪不触发；无 ASR、收音间断或持续误判可自行复原',()=>{
  const g=new LocalSpeech(),render=wave(1100,12500),echo=wave(1100,4000);
  const noise=Buffer.alloc(bytes);let seed=42;
  for(let i=0;i<bytes;i+=2){seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    noise.writeInt16LE((seed>>>18)-8192,i);}
  const seq=(data,n,expected)=>{
    for(let i=0;i<n;i++){now+=20;g.sent(1,render,now,1);g.capture(data,now,true);
      if (expected!==undefined)assert.equal(g.target(1,now),expected);}
  };
  let now=0;g.reply(1);
  seq(noise,12,1);seq(echo,12,1);seq(wave(220,200),12,1);seq(near,2,1);seq(silence,8,1);
  seq(near,6);assert.ok(g.target(1,now)<.05);
  // A gap alone restores gain even if capture stops.
  now+=150;assert.equal(g.target(1,now),1);
  seq(near,6);assert.ok(g.target(1,now)<.05);
  seq(near,78);assert.equal(g.target(1,now),1);
  seq(silence,8,1);seq(near,5);assert.ok(g.target(1,now)<.05);
  seq(silence,8);assert.equal(g.target(1,now),1);
  assert.equal(g.status().localAsrMs,null);
});

test('拒写不算送出或多次衰减；首包只配同轮完整已播回执；清空确认不等下一次重试',t=>{
  const f=fixture(t);f.start();f.output(1);
  f.block(true);
  for(let ms=20;ms<=80;ms+=20){f.at(1000+ms);f.voice.capture(near);}
  assert.equal(f.status().localDuckMs,null);
  f.at(1100);const rejected=f.rejects.at(-1).pcm;
  f.block(false);f.at(1120);
  assert.deepEqual(f.writes.at(-1).pcm,rejected);
  assert.equal(f.status().localDuckMs,120);
  const oldAck=f.writes.at(-1).ack;
  f.input('started');f.input('delta','item-1','换话题');f.input('completed','item-1','换话题');
  assert.equal(f.clearCount(),1);
  assert.equal(f.wire.filter(e=>e.type==='response.cancel').length,1);
  f.msg('response.canceled',{response_id:'r1'});
  f.block(true);f.at(1220);f.output(2,12,-6000);
  assert.equal(f.status().asrPacketMs,100);
  assert.equal(f.status().packetPlayedMs,null);
  oldAck(true);assert.equal(f.status().packetPlayedMs,null);
  f.at(1226);f.block(false);f.ackClear();
  assert.equal(f.writes.at(-1).at,1226);
  assert.ok(level(f.writes.at(-1).pcm)>5500);
  assert.ok(Math.abs(f.writes.at(-1).pcm.readInt16LE(100))>5500);
  f.writes.at(-1).ack(false);assert.equal(f.status().packetPlayedMs,null);
  f.at(1246);f.at(1251);f.writes.at(-1).ack(true);
  assert.equal(f.status().packetPlayedMs,31);
  assert.equal(f.status().lastCut.clearMs,106);
  assert.equal(f.status().lastCut.resumeMs,131);
  assert.doesNotMatch(JSON.stringify(f.status()),/item-1|换话题|fixture/);
});

test('没有授权开启、握手未完成、断开和复用 ID 均不能借用上轮计时',t=>{
  const f=fixture(t);
  f.voice.capture(near);assert.equal(f.wire.length,0);
  f.voice.start();f.voice.capture(near);assert.equal(f.wire.length,0);
  f.msg('session.created');
  f.input('started','old');f.input('completed','other');
  f.at(1050);f.output(1,4);assert.equal(f.status().asrPacketMs,null);
  const old=f.writes[0].ack;
  f.output(2,4);old(true);assert.equal(f.status().packetPlayedMs,null);
  f.msg(tts+'done',{response_id:'r2'});
  f.input('started','old');f.input('delta','old','停止');f.input('completed','old','停止');
  f.output(3,4);assert.equal(f.status().asrPacketMs,null);
  f.voice.stop();const before=f.status();f.voice.capture(near);f.writes.at(-1).ack(true);
  assert.deepEqual(f.status(),before);
});

test('纯静音输出不能伪报实际压低；失败、自然切轮和旧回执不为下一轮补值',t=>{
  const f=fixture(t);f.start();f.output(1,15,0);
  for(let i=1;i<=6;i++){f.at(1000+i*20);f.voice.capture(near);}
  assert.equal(f.status().localDuckMs,null);
  const old=f.writes.at(-1).ack;
  f.msg(tts+'done',{response_id:'r1',status_code:1});
  f.output(2,20,6000);
  f.at(1360);old(true);assert.equal(f.status().packetPlayedMs,null);
  assert.equal(f.status().localDuckMs,null);assert.equal(f.status().localAsrMs,null);
  assert.ok(level(f.writes.at(-1).pcm)>5500);
  f.msg('error',{error:{code:'private-fixture'}});
  assert.equal(f.status().phase,'failed');
  const n=f.status().uploaded;
  f.writes.at(-1).ack(true);f.voice.capture(near);
  assert.equal(f.status().packetPlayedMs,null);assert.equal(f.status().uploaded,n);
  assert.doesNotMatch(JSON.stringify(f.status()),/private-fixture/);
});

test('先后两个未确认的本地开口，迟到识别不能强配第二个',()=>{
  const g=new LocalSpeech(),render=wave(850,5000);g.reply(1);
  for(let i=1;i<=20;i++) {
    const now=i*20;
    g.sent(1,render,now,1);
    g.capture(i>=6 && i<=14 ? silence : near,now,true);
  }
  assert.ok(g.target(1,400)<.05);
  g.started(400,true);assert.equal(g.status().localAsrMs,null);
  assert.equal(g.diag().nullReason,'unpaired');
});

test('即时模式不使用本地压低，但远端识别开始仍立即取消；无识别首包不杜撰耗时',t=>{
  const f=fixture(t,'instant');f.start();f.output(1);
  for(let ms=20;ms<=400;ms+=20){f.at(1000+ms);f.voice.capture(near);}
  assert.ok(f.writes.every(w=>level(w.pcm)>5500));assert.equal(f.status().localDuckMs,null);
  assert.equal(f.status().asrPacketMs,null);f.input('started');
  assert.equal(f.clearCount(),1);assert.equal(f.wire.filter(e=>e.type==='response.cancel').length,1);
  assert.equal(f.status().localAsrMs,null);
  assert.ok(!Object.hasOwn(f.status(),'localDiag'));
});

for(const adjacent of [true,false]) test('迟到识别和 68 ms 判定：'+(adjacent?'相邻开口保持未知':'单一开口保留首次真实送出'),t=>{
  const f=fixture(t);f.start();f.output(1,80);
  const start=adjacent?1300:1000;
  if(adjacent) for(let at=1020;at<=1300;at+=20){f.at(at);f.voice.capture(at<=1100?near:silence);}
  for(let at=start+20;at<=start+600;at+=20){f.at(at);f.voice.capture(near);}
  const first=f.writes.find(w=>w.at>start && level(w.pcm)<1500).at-start;
  assert.equal(first,80);
  f.input('started');
  const check=()=>{
    assert.equal(f.status().localDuckMs,adjacent?null:first);
    assert.equal(f.status().localAsrMs,adjacent?null:600);
  };
  check();
  f.at(start+620);f.voice.capture(near);f.input('started');check();
  f.at(start+640);f.voice.capture(near);check();
  f.at(start+668);f.input('delta','item-1','请换个话题');check();
  assert.equal(f.status().lastCut.decisionMs,68);
  assert.equal(f.wire.filter(x=>x.type==='response.cancel').length,1);
  t.diagnostic(JSON.stringify({adjacent,actualFirstDuckMs:first,reportedDuck:f.status().localDuckMs,
    reportedAsr:f.status().localAsrMs,decisionMs:68}));
});

test('自然切换回复不能洗掉近期未配对开口；清空及迟到旧写入不替新轮补值',()=>{
  const g=new LocalSpeech(),render=wave(920,7000);
  g.reply(1);let at=0;
  function steps(owner,pcm,count){
    for(let i=0;i<count;i++){at+=20;g.sent(owner,render,at,g.target(owner,at));g.capture(pcm,at,true);}
  }
  steps(1,near,5);g.reply(0);g.reply(2);
  steps(2,silence,10);steps(2,near,8);
  assert.ok(g.target(2,at)<.1);
  g.started(at,true);
  g.sent(1,render,at+20,.02);g.sent(2,render,at+20,.02);
  assert.deepEqual(g.status(),{localDuckMs:null,localAsrMs:null});
});

test('diagnostics count only owned playback observations, return bounded scalars and a detached copy',()=>{
  const g=new LocalSpeech();
  const names=['frames','noRef','inhibited','echo','quiet','rough','harmonic','weak','strong',
    'attack','activations','duckedFrames','floor','maxRms'];
  const first=g.diag();assert.deepEqual(Object.keys(first).sort(),[...names,'nullReason'].sort());
  assert.equal(first.nullReason,'never');first.frames=41;
  assert.equal(g.capture(near,0,true),'near');g.reply(1);
  assert.equal(g.capture(Buffer.alloc(2),20,true),'unknown');
  assert.equal(g.capture(near,40,false),'near');assert.equal(g.diag().frames,0);
  assert.equal(g.capture(silence,60,true),'quiet');
  assert.equal(g.diag().noRef,1);
  const render=wave(890,8000);let at=60;
  const step=pcm=>{at+=20;g.sent(1,render,at,1);return g.capture(pcm,at,true);};
  assert.equal(step(wave(890,1200)),'unknown');
  assert.equal(step(wave(310,115)),'tail'); // periodic but below the strong threshold
  assert.equal(step(wave(4500,2000)),'tail'); // fails roughness
  const noise=Buffer.alloc(bytes);let seed=7,previous=0;
  for(let i=0;i<bytes;i+=8){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const x=(seed>>>18)-8192;
    noise.writeInt16LE(Math.round((x+previous)/2),i);previous=x;
  }
  assert.equal(step(noise),'tail'); // smooth but aperiodic
  const shaped=wave(5390,2500);
  for(let i=0;i<bytes;i+=2)shaped.writeInt16LE(Math.round(shaped.readInt16LE(i)*(.18+.82*i/bytes)),i);
  assert.equal(step(shaped),'tail');assert.equal(step(shaped),'tail');
  for(let i=0;i<4;i++)assert.equal(step(near),'near');
  g.started(at,true);assert.equal(g.diag().nullReason,'uncertain');
  g.sent(1,silence,at,.1);g.sent(2,render,at,.1);g.sent(1,render,at,.1);
  g.finished();step(near);g.started(at,false);
  const d=g.diag();assert.equal(d.nullReason,'unidentified');
  for(const k of names)assert.ok(Number.isSafeInteger(d[k]) && d[k]>0,k);
  assert.ok(d.floor<=32768 && d.maxRms<=32768);
  assert.equal(d.activations,1);assert.equal(d.duckedFrames,1);
  assert.equal(d.frames,d.echo+d.quiet+d.rough+d.harmonic+d.weak+d.strong);
  assert.deepEqual(g.status(),{localDuckMs:null,localAsrMs:null});
});

test('an identified but stale active onset is not timed or confused with an absent onset',()=>{
  const g=new LocalSpeech();g.reply(1);g.started(0,true);
  assert.equal(g.diag().nullReason,'never');
  for(let at=20;at<=100;at+=20){g.sent(1,silence,at,1);g.capture(near,at,true);}
  g.started(251,true);assert.equal(g.diag().nullReason,'stale');assert.equal(g.status().localAsrMs,null);
});

test('sequenced Windows burst timing preserves linked weak-to-strong onset; gaps and legacy jitter do not',()=>{
  const run=(seqGap,lastDt=38)=>{
    const g=new LocalSpeech();g.reply(1);let now=0;
    const step=(pcm,dt,seq)=>{
      now+=dt;g.sent(1,silence,now,1);return g.capture(pcm,now,true,seq);
    };
    for(let i=0;i<30;i++)step(silence,20,false);
    assert.equal(step(wave(310,65),20,seqGap===undefined?undefined:false),'tail');
    assert.equal(step(wave(310,65),2,seqGap===undefined?undefined:false),'tail');
    assert.equal(step(wave(310,260),lastDt,seqGap),'near');
    return {g,now};
  };
  const good=run(false);
  assert.ok(good.g.target(1,good.now)<.25);
  assert.equal(good.g.diag().activations,1);
  for(const f of [run(true),run(undefined),run(false,121)]) {
    assert.equal(f.g.target(1,f.now),1);assert.equal(f.g.diag().activations,0);
  }
  good.g.capture(near,good.now+20,true,true);
  assert.equal(good.g.target(1,good.now+20),1);
  assert.ok(Number.isSafeInteger(good.g.frameRms()) && good.g.frameRms()>0 && good.g.frameRms()<=32768);
  good.g.capture(silence,good.now+40,false,false);assert.equal(good.g.frameRms(),0);
  good.g.capture(Buffer.alloc(2),good.now+42,false,false);assert.equal(good.g.frameRms(),0);
});
