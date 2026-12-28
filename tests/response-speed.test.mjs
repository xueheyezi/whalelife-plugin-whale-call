/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ReplyStart,nonzero} from '../src/reply-start.ts';
import {Speaker} from '../src/resample.ts';
import {Realtime} from '../src/realtime.ts';
import {AnswerLatency} from '../src/playback.ts';
import {Media} from '../src/media.ts';
import {format} from '../src/pcm.ts';
import {defaults} from '../src/delivery.ts';
import {asr,tts} from './fake-seed.mjs';

const zeros=n=>Buffer.alloc(n*960);
const tone=(n=1,v=3800)=>{const p=zeros(n);for(let i=0;i<p.length;i+=2)p.writeInt16LE(v,i);return p;};
const near=Buffer.alloc(1920);
for(let i=0;i<960;i++)near.writeInt16LE(Math.round(5300*Math.sin(i*2*Math.PI*282/48000)),i*2);

// Drive only the normal Realtime message / capture / receipt entry points.
// Timers, bridge, model and non-linguistic PCM are all in memory.
function fixture(t) {
  let time=1000,reject=false,seq=0,clear;
  const timers=new Map(),writes=[],refused=[],mem=[];
  t.mock.method(performance,'now',()=>time);
  t.mock.method(globalThis,'setTimeout',(fn,ms)=>{
    const id={unref(){}};timers.set(id,{fn,at:time+Math.max(1,ms)});return id;
  });
  t.mock.method(globalThis,'clearTimeout',id=>timers.delete(id));
  const at=until=>{
    while(true) {
      const job=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
      if(!job || job[1].at>until)break;
      timers.delete(job[0]);time=job[1].at;job[1].fn();
    }
    assert.ok(until>=time);time=until;
  };
  const ws=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,send(){},close(){},terminate(){}});
  const voice=new Realtime({voice:'fixture',open:()=>ws,delivery:{...defaults,interruption:'balanced'}},{
    write:(pcm,ack)=>{(reject?refused:writes).push({time,pcm,ack});return !reject;},
    pending:()=>0,clear:cb=>{clear=cb;return true;}
  },{remember:p=>mem.push(p)});
  const send=(type,msg={})=>ws.emit('message',Buffer.from(JSON.stringify({type,...msg})),false);
  voice.start();ws.emit('open');send('session.created');
  const ids=()=>({question_id:'q'+seq,response_id:'r'+seq});
  return {at,writes,refused,mem,voice,clear:()=>clear?.(),reject:v=>{reject=v;},status:()=>voice.status(),
    input:(type,id='i')=>send(asr+type,{item_id:id,transcript:'fixture'}),
    start:()=>{seq++;send(tts+'started',ids());},
    audio:pcm=>send(tts+'delta',{delta:pcm.toString('base64'),...ids()}),
    end:()=>send(tts+'done',ids()),text:()=>send('response.output_text.done',{...ids(),text:'fixture'}),
    canceled:()=>send('response.canceled',ids())};
}

test('同一虚拟音频时钟：完整 20 ms 的微弱首音不等下一包，且早于原 FIR 的有声回执',t=>{
  const f=fixture(t);
  const first=tone(1,2),later=tone(3);
  const baseline=new Speaker();
  f.input('started');f.input('completed');f.at(1050);f.start();
  assert.equal(baseline.push(first).length,0);f.audio(first);
  assert.equal(f.writes.length,1);assert.ok(nonzero(f.writes[0].pcm));
  f.at(1070);f.writes[0].ack(true);
  f.at(1130);assert.ok(nonzero(baseline.push(later)[0]));f.audio(later);f.end();
  // Same full-frame bridge delay of 20 ms: legacy first write at 1130,
  // current at 1050. Not a measurement of a cloud model or a phone.
  assert.equal(f.status().asrPacketMs,50);assert.equal(f.status().packetPlayedMs,20);
  assert.equal(f.status().packetVoicedMs,20);assert.equal(f.status().nearVoicedMs,null);
  t.diagnostic(JSON.stringify({nextPacketGapMs:80,legacyFirstVoicedAckMs:100,currentFirstVoicedAckMs:20}));
});

test('首部最多跳过 200 ms；较长前静音可完整回执，但不冒充有声或中途停顿',t=>{
  const f=fixture(t);f.start();f.audio(Buffer.concat([zeros(13),tone(1),zeros(5),tone(1)]));f.end();
  f.at(1020);f.writes[0].ack(true);
  assert.equal(f.status().packetPlayedMs,20);assert.equal(f.status().packetVoicedMs,null);
  f.at(1220);
  assert.equal(f.writes.length,10);
  assert.ok(f.writes.slice(0,2).every(x=>!nonzero(x.pcm)));
  assert.ok(f.writes.slice(5,8).every(x=>!nonzero(x.pcm)));
  assert.ok(nonzero(f.writes.at(-1).pcm));
  f.writes.at(-1).ack(true);assert.equal(f.status().packetVoicedMs,220);
});

test('纯静音回答不产生听见的回复记忆或接续；拒写和旧/失效回执不冒充新答',t=>{
  const f=fixture(t);f.start();f.audio(tone(4));const old=f.writes[0];
  f.voice.interrupt();f.clear();f.canceled();
  f.input('started');f.input('completed');f.at(1030);f.start();f.text();
  f.reject(true);f.audio(zeros(13));const rejected=f.refused[0];f.end();
  rejected.ack(true);old.ack(true);assert.equal(f.status().packetPlayedMs,null);
  f.reject(false);f.at(1120);for(const w of f.writes.slice(1))w.ack(true);
  assert.ok(Number.isInteger(f.status().packetPlayedMs));assert.equal(f.status().packetVoicedMs,null);
  assert.equal(f.status().lastCut.resumeMs,null);assert.deepEqual(f.mem,[]);
  f.input('started','j');f.input('completed','j');f.start();f.text();f.audio(tone(1));f.end();
  f.at(1160);const last=f.writes.at(-1);assert.ok(nonzero(last.pcm));
  rejected.ack(true);assert.equal(f.status().packetVoicedMs,null);
  last.ack(true);last.ack(true);assert.equal(f.mem.length,1);
  assert.ok(Number.isInteger(f.status().lastCut.resumeMs));assert.equal(f.status().replyPlayedMs,20);
});

for(const uncertain of [false,true])test('同一 ASR 区间的近端末帧估计：'+(uncertain?'有缺口留空':'连续独立证据'),t=>{
  const f=fixture(t);f.input('started');
  for(const at of [1020,1040,1060,1080]){f.at(at);f.voice.capture(near);}
  for(const at of uncertain?[1120,1140,1160]:[1100,1120,1140]){f.at(at);f.voice.capture(zeros(2));}
  f.input('completed');f.input('completed');f.at(1200);f.start();f.audio(tone());
  f.at(1220);f.writes[0].ack(true);assert.equal(f.status().nearVoicedMs,uncertain?null:140);
  assert.equal(f.status().nearAsrMs,uncertain?null:60);
  assert.doesNotMatch(JSON.stringify(f.status()),/fixture/);
});

test('unknown interruption onset does not poison a separately qualified post-clear endpoint',t=>{
  const f=fixture(t);
  f.start();f.audio(tone(20));f.input('started');
  assert.equal(f.status().localAsrMs,null);
  f.at(1160);assert.equal(f.status().interruptions,1);f.canceled();
  for(let at=1180;at<=1280;at+=20){f.at(at);f.voice.capture(near);} // waiting on clear
  f.clear(); // residual playback through 1440 inclusive
  for(let at=1300;at<=1520;at+=20){f.at(at);f.voice.capture(near);}
  for(let at=1540;at<=2720;at+=20){f.at(at);f.voice.capture(zeros(2));}
  f.input('completed');f.at(2760);f.start();f.audio(tone());
  assert.equal(f.status().localAsrMs,null);
  assert.equal(f.status().nearAsrMs,1200);
  assert.equal(f.status().nearVoicedMs,null);
  f.at(2780);f.writes.at(-1).ack(true);assert.equal(f.status().nearVoicedMs,1260);
});

test('arriving during playback, pending clear or the 160ms residual cannot establish the endpoint',t=>{
  const f=fixture(t);f.start();f.audio(tone(20));f.input('started');
  for(let at=1020;at<=1220;at+=20){f.at(at);f.voice.capture(near);}
  f.canceled();f.clear();
  for(let at=1240;at<=1380;at+=20){f.at(at);f.voice.capture(near);}
  for(let at=1400;at<=1460;at+=20){f.at(at);f.voice.capture(zeros(2));}
  f.input('completed');f.start();f.audio(tone());f.writes.at(-1).ack(true);
  assert.equal(f.status().nearAsrMs,null);assert.equal(f.status().nearVoicedMs,null);
});

test('cloud endpoint accepts contiguous quiet up to 2500ms, never missing or stale observations',()=>{
  const endpoint=(delay,gap=20,lag=0)=>{
    const timing=new AnswerLatency();timing.started('u');
    for(const at of [20,40,60])timing.capture(at,'near');
    for(let at=60+gap;at<=60+delay;at+=20)timing.capture(at,'quiet');
    timing.completed('u',60+delay+lag);timing.reply();return timing.status().nearAsrMs;
  };
  for(const delay of [600,1200,2500])assert.equal(endpoint(delay),delay);
  assert.equal(endpoint(2500,20,1),null);
  assert.equal(endpoint(600,36),null);assert.equal(endpoint(600,9),null);
  assert.equal(endpoint(600,20,36),null);
});

test('tail holds but does not advance a qualified near frame, invent one, or count as quiet',()=>{
  const endpoint=(sequence,quiet=3)=>{
    const timing=new AnswerLatency();timing.started('u');let now=0;
    for(const kind of [...sequence,...Array(quiet).fill('quiet')])timing.capture(now+=20,kind);
    timing.completed('u',now);timing.reply();return timing.status().nearAsrMs;
  };
  const n=Array(3).fill('near'),tails=n=>Array(n).fill('tail');
  for(let len=1;len<=4;len++)assert.equal(endpoint([...n,...tails(len)]),(len+3)*20);
  assert.equal(endpoint([...n,...tails(5)]),null);
  assert.equal(endpoint(['near','near','tail','near']),null);
  assert.equal(endpoint([...n,'tail'],2),null);
  assert.equal(endpoint([...n,'tail','unknown']),null);
});

for(const gap of [false,true,undefined]) test('Windows packet bursts preserve qualified timing only with contiguous sequence: '+gap,t=>{
  const f=fixture(t);f.input('started');
  for(const at of [1020,1022,1060,1062]) {
    f.at(at);f.voice.capture(near,gap===undefined?undefined:false);
  }
  for(const at of [1100,1102,1140,1142]) {
    f.at(at);f.voice.capture(zeros(2),gap===undefined?undefined:gap && at===1100);
  }
  f.at(1200);f.input('completed');f.at(1220);f.start();f.audio(tone());
  f.at(1240);f.writes[0].ack(true);
  assert.equal(f.status().nearAsrMs,gap===false?138:null);
  assert.equal(f.status().nearVoicedMs,gap===false?178:null);
  const diag=f.status().nearDiag;
  assert.deepEqual({...diag,maxRms:0},{reason:gap===false?'ok':'gap',frames:8,near:4,
    tail:0,quiet:4,unknown:0,minDtMs:2,maxDtMs:38,maxRms:0,afterNearMs:gap===false?138:null});
  assert.ok(Number.isSafeInteger(diag.maxRms) && diag.maxRms>0 && diag.maxRms<=32768);
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(f.status())),'nearDiag'),false);
  assert.equal(Object.hasOwn({...f.status()},'nearDiag'),false);
  diag.frames=123;
  assert.equal(f.status().nearDiag.frames,8);
});

test('accepted media audio passes its actual sequence gap; duplicates and old frames never reach voice capture',()=>{
  const gaps=[],sent=[],receiver={stats:{received:0,gaps:0},capture:pcm=>sent.push(pcm),
    voice:{capture:(_pcm,gap)=>gaps.push(gap)}};
  const session={hello:true,routes:true,callId:'fixture',lastSeq:-1,reference:[],filter:{process:pcm=>pcm}};
  const receive=sequence=>Media.prototype.receive.call(receiver,session,{type:'audio',
    frame:{...format,sequence,callId:'fixture',timestamp:0,data:zeros(2).toString('base64')}});
  for(const sequence of [10,11,11,9,13,14])receive(sequence);
  assert.deepEqual(gaps,[false,false,true,false]);
  assert.equal(receiver.stats.gaps,1);assert.equal(receiver.stats.received,4);assert.equal(sent.length,4);
});

test('near diagnostic explains endpoint failures and preserves only the most recent bounded listening summary',()=>{
  const a=new AnswerLatency();assert.equal(a.diag().reason,'none');
  const start=()=>{
    const timing=new AnswerLatency();timing.started('i');
    for(const at of [20,40,60])timing.capture(at,'near',false,800);
    return timing;
  };
  const finish=(timing,end,reason,afterNearMs)=>{
    timing.completed('i',end);timing.reply();
    assert.equal(timing.status().nearAsrMs,reason==='ok'?afterNearMs:null);
    assert.equal(timing.diag().reason,reason);assert.equal(timing.diag().afterNearMs,afterNearMs);
  };
  a.started('i');a.capture(20,'quiet',false,0);finish(a,20,'no-near',null);
  let d=start();d.capture(80,'quiet',false);d.capture(100,'quiet',false);
  finish(d,100,'short-quiet',40);
  d=start();d.capture(80,'unknown',false,1800);finish(d,100,'unknown-reset',null);
  assert.equal(d.diag().unknown,1);assert.equal(d.diag().maxRms,1800);
  d=start();d.capture(81,'unknown',true);finish(d,100,'gap',null);
  d=start();d.capture(181,'quiet',false);finish(d,181,'gap',null);
  for(const count of [4,5]) {
    d=start();let t=60;
    for(let i=0;i<count;i++)d.capture(t+=20,'tail',false);
    for(let i=0;i<3;i++)d.capture(t+=20,'quiet',false,0);
    finish(d,t,count===4?'ok':'tail-overflow',count===4?140:null);
    assert.equal(d.diag().tail,count);
  }
  d=start();for(const at of [80,100,120])d.capture(at,'quiet',false);
  finish(d,240,'ok',180);
  d=start();for(const at of [80,100,120])d.capture(at,'quiet',false);
  finish(d,241,'stale-capture',181);
  d=start();for(let at=80;at<=2580;at+=20)d.capture(at,'quiet',false);
  finish(d,2580,'too-late',2520);
  d=start();d.capture(120061,'quiet',false,40000);
  assert.equal(d.diag().maxDtMs,120000);assert.equal(d.diag().maxRms,32768);
  d.capture(120081,'quiet',false,NaN);assert.equal(d.diag().maxRms,32768);
  d.completed('different',120081);assert.equal(d.diag().reason,'conflict');
  d.started('next');assert.deepEqual(d.diag(),{reason:'no-near',frames:0,near:0,tail:0,quiet:0,
    unknown:0,minDtMs:null,maxDtMs:null,maxRms:0,afterNearMs:null});
  d.started('conflicting');assert.equal(d.diag().reason,'conflict');
});

test('大包先交付第一帧；逐字节和整包、尾样本、自然停顿的结果完全一致',t=>{
  const weak=zeros(1);weak.writeInt16LE(1,958);
  const raw=Buffer.concat([zeros(4),weak,tone(30),zeros(4),tone(3),Buffer.from([19,0])]);
  const calls=[],orig=Speaker.prototype.push,spy=t.mock.method(Speaker.prototype,'push',function(chunk,end){
    calls.push(chunk.length);return orig.call(this,chunk,end);
  });
  const a=[],whole=new ReplyStart();
  whole.push(raw,false,frames=>{
    if(!a.length){assert.equal(frames.length,1);assert.ok(nonzero(frames[0]));assert.ok(Math.max(...calls)<=1008);}
    a.push(...frames);
  });
  whole.push(Buffer.alloc(0),true,frames=>a.push(...frames));
  spy.mock.restore();
  const b=[],chunks=new ReplyStart(),append=frames=>b.push(...frames);
  for(let i=0;i<raw.length;i++)chunks.push(raw.subarray(i,i+1),false,append);
  chunks.push(Buffer.alloc(0),true,append);
  assert.deepEqual(a,b);assert.equal(a.length,39);
  assert.throws(()=>new ReplyStart().push(Buffer.from([1]),true,append));
});

test('同包 100 ms 数字静音后接轻声：实际有声送出和完整回执均提前，不挪首包起点',t=>{
  const f=fixture(t),raw=Buffer.concat([zeros(5),tone(2,2)]);
  const s=new Speaker(),original=[...s.push(raw),...s.push(Buffer.alloc(0),true)];
  const oldAt=20*original.findIndex(nonzero);
  f.input('started');f.input('completed');f.at(1100);f.start();f.audio(raw);f.end();
  assert.ok(nonzero(f.writes[0].pcm));assert.equal(f.writes[0].time,1100);
  assert.ok(oldAt>=80);f.at(1120);f.writes[0].ack(true);
  assert.equal(f.status().asrPacketMs,100);assert.equal(f.status().packetVoicedMs,20);
  t.diagnostic(JSON.stringify({leadingZerosMs:100,oldFirstSignalMs:oldAt,newFirstSignalMs:0,
    oldFirstSignalAckMs:oldAt+20,newFirstSignalAckMs:20}));
});

test('静音超过可跳预算，下一包只有 20 ms 轻声也可立即插值，不再欠一包',()=>{
  const stream=new ReplyStart(),frames=[];
  const put=f=>frames.push(...f);
  stream.push(zeros(12),false,put);
  assert.equal(frames.length,2);assert.ok(frames.every(f=>!nonzero(f)));
  stream.push(tone(1,1),false,put);
  assert.equal(frames.length,3);assert.ok(nonzero(frames[2]));
  stream.push(Buffer.alloc(0),true,put);assert.equal(frames.length,3);
});
