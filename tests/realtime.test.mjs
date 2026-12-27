/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {Realtime} from '../src/realtime.ts';
import {seedOptions} from '../src/seed.ts';
import {bytes,probeFrame} from '../src/pcm.ts';
import {fakeSeed,sample,asr,tts} from './fake-seed.mjs';
import {until} from './fake-media.mjs';

async function connected(t,options={}) {
  const f=await fakeSeed(t,options);
  const output=[];
  let cleared=0,blocked=false;
  const voice=new Realtime(f.options,{
    write:pcm=>{if(blocked) return false; output.push(pcm); return true;},
    pending:()=>0,
    clear:()=>{cleared++;return true;},
  });
  t.after(()=>voice.stop());
  const status=()=>voice.status();
  voice.start();
  if (options.manual) await until(()=>f.input.length);
  else await until(()=>status().phase==='listening');
  return {...f,voice,status,outputFrames:output,clears:()=>cleared,block:value=>{blocked=value;}};
}

test('模型只允许固定供应商，禁止自定义目标、透传参数或把密钥放入配置',()=>{
  const cfg={enabled:true,provider:'seeduplex'};
  const key='x'.repeat(32);
  const options=seedOptions(cfg,key);
  assert.ok(!JSON.stringify(options).includes(key));
  for (const patch of [{enabled:'true'},{provider:'local'},{voice:'bad voice'},{key},{endpoint:'ws://127.0.0.1'},
    {voice:'a'.repeat(97)},{instructions:'读出历史'}]) assert.throws(()=>seedOptions({...cfg,...patch},key));
  assert.throws(()=>seedOptions(cfg,''));
  assert.throws(()=>seedOptions(cfg,key+'\r\nX: leaked'));
});

test('握手前不缓存、不上传，协商格式正确，握手后静音与语音同样实时发送',async t=>{
  const f=await connected(t,{manual:true});
  const create=f.input[0];
  assert.equal(create.type,'session.create');
  assert.equal(create.session.model,'1.2.6.1');
  assert.deepEqual(create.session.audio.input.format,{type:'pcm',rate:16000});
  assert.deepEqual(create.session.audio.output.format,{type:'pcm_s16le',rate:24000});
  assert.equal(create.session.audio.output.voice,'test_voice');
  assert.ok(!('id' in create.session) && !('tools' in create.session));
  f.voice.capture(probeFrame(1));
  await delay(35);
  assert.equal(f.input.length,1);
  f.send('session.created');
  await until(()=>f.status().phase==='listening');
  f.voice.capture(Buffer.alloc(bytes));
  f.voice.capture(probeFrame(2));
  await until(()=>f.times.length===2);
  const audio=f.events('input_audio_buffer.append').map(msg=>Buffer.from(msg.audio,'base64'));
  assert.deepEqual(audio[0],Buffer.alloc(640));
  assert.equal(audio[1].length,640);
  assert.ok(audio[1].some(v=>v));
  assert.equal(f.voice.stop(),true);
  f.voice.capture(probeFrame(3));
  await until(()=>f.events('session.close').length);
  assert.equal(f.voice.stop(),false);
  assert.equal(f.status().phase,'stopped');
  assert.equal(f.times.length,2);
});

test('全双工插话清空缓冲，确认前后迟到的旧语音、旧结束事件与用量不串话',async t=>{
  const f=await connected(t);
  f.send(asr+'completed',{transcript:'不应泄露的词'});
  f.output('started',1,{response_id:''});
  f.output('delta',1,{delta:sample(6000,960*35)});
  await until(()=>f.outputFrames.length>0);
  assert.equal(f.status().phase,'responding');
  assert.ok(Number.isInteger(f.status().firstPacketMs));
  f.voice.capture(probeFrame(2));
  await until(()=>f.times.length>0);
  f.send(asr+'started');
  f.send(asr+'started');
  await until(()=>f.events('response.cancel').length===1);
  assert.equal(f.clears(),1);
  assert.equal(f.status().bufferedMs,0);
  const cut=f.outputFrames.length;
  f.voice.capture(probeFrame(3));
  f.output('delta',1,{delta:sample()});
  f.output('done',1);
  f.send('response.canceled',{event_id:'ack'});
  f.output('started',1);
  f.output('delta',1,{delta:sample()});
  f.output('started',2,{response_id:''});
  f.output('delta',1,{delta:sample()});
  f.send('response.done',{usage:{tokens:99}});
  f.output('done',1);
  f.output('delta',2,{delta:sample(-5000,1500)});
  f.output('done',2);
  await until(()=>f.outputFrames.length>=cut+2 && f.times.length===2);
  await delay(45);
  assert.equal(f.outputFrames.length,cut+2);
  assert.ok(f.outputFrames.slice(cut).every(p=>p.readInt16LE(220)<-4500));
  assert.equal(f.status().interruptions,1);
  assert.equal(f.status().phase,'listening');
  assert.ok(!JSON.stringify(f.status()).includes('不应泄露'));
  assert.equal(f.events('response.cancel').length,1);
});

test('豆包只在开始事件给出编号，后续音频包沿用当前轮，取消或结束后不再播放',async t=>{
  const f=await connected(t);
  const chunk=value=>f.send(tts+'delta',{delta:sample(value,960)});
  chunk(1000);
  f.send(asr+'started',{item_id:'i'});
  f.send(asr+'delta',{item_id:'i',delta:'测试'});
  f.send(asr+'completed',{item_id:'i',transcript:'测试'});
  f.send('response.output_text.delta',{delta:'你好'});
  f.output('started',1);
  f.send('response.output_text.done',{text:'你好'});
  f.send(tts+'delta',{delta:sample(5000,1920)});
  await until(()=>f.outputFrames.length || !f.status().active);
  assert.equal(f.status().issue,undefined);
  assert.equal(f.outputFrames.length,1);
  assert.ok(Number.isInteger(f.status().firstPacketMs));
  assert.equal(f.voice.interrupt(),true);
  chunk(4000);
  f.send('response.canceled',{response_id:'r1'});
  chunk(4000);
  f.output('started',1);
  chunk(4000);
  f.output('started',2);
  f.output('delta',1,{delta:sample(4000,960)});
  chunk(-6000);
  chunk(-5000);
  f.send(tts+'done');
  chunk(4000);
  await until(()=>f.outputFrames.length>=3 && f.status().phase==='listening');
  await delay(60);
  assert.equal(f.outputFrames.length,3);
  assert.ok(f.outputFrames.slice(1).every(p=>p.readInt16LE(180)<-4500));
});

test('远端取消立即停止，手动清除已生成的余音不再发送取消指令',async t=>{
  const f=await connected(t);
  f.block(true);
  f.output('started',1);
  f.output('delta',1,{delta:sample()});
  await until(()=>f.status().bufferedMs>0);
  f.send('response.canceled');
  await until(()=>f.clears()===1);
  f.output('started',2);
  f.output('delta',2,{delta:sample()});
  f.output('done',2);
  await until(()=>f.status().bufferedMs===40);
  assert.ok(f.voice.interrupt());
  f.block(false);
  await delay(60);
  assert.equal(f.outputFrames.length,0);
  assert.equal(f.clears(),2);
  assert.equal(f.events('response.cancel').length,0);
});

test('上行拥塞只保留最近三帧，停止后不补发',async t=>{
  const f=await connected(t);
  for(let i=0;i<80;i++) f.voice.capture(Buffer.alloc(bytes));
  assert.ok(f.status().dropped>=76);
  f.voice.stop();
  await until(()=>f.events('session.close').length);
  assert.equal(f.times.length,1);
});

test('打断未确认时限时关闭，拒绝继续发送与复用',async t=>{
  const f=await connected(t);
  f.output('started',1);
  await until(()=>f.status().phase==='responding');
  assert.equal(f.voice.interrupt(),true);
  f.output('started',2);
  f.output('delta',2,{delta:sample()});
  await until(()=>!f.status().active);
  assert.equal(f.status().issue,'timeout');
  assert.equal(f.outputFrames.length,0);
  f.voice.start();
  await delay(35);
  assert.equal(f.sessions.length,1);
});

for (const [label,issue,attack,anonymousStart] of [
  ['模型拒绝请求','service',f=>f.send('error',{message:'private-text'})],
  ['非 PCM 数据','protocol',f=>f.output('delta',1,{delta:'!bad'})],
  ['整轮缺少回复身份','protocol',f=>f.send(tts+'delta',{delta:sample()}),true],
  ['二进制帧','protocol',f=>f.sessions[0].socket.send(Buffer.from('private-text'))],
  ['断网','network',f=>f.sessions[0].socket.terminate()],
  ['播放积压','backlog',f=>{for(let n=0;n<5;n++) f.output('delta',1,{delta:sample(30,960*48)});}],
]) test(label+'时只停止本次模型会话，无敏感错误或重试',async t=>{
  const f=await connected(t);
  f.block(true);
  if(anonymousStart) f.send(tts+'started');
  else f.output('started',1);
  attack(f);
  await until(()=>!f.status().active);
  assert.equal(f.status().issue,issue);
  if(issue==='backlog') assert.equal(f.status().pressure,'playback');
  assert.equal(f.status().bufferedMs,0);
  assert.equal(f.clears(),1);
  assert.ok(!JSON.stringify(f.status()).includes('private-text'));
  assert.equal(f.sessions.length,1);
});

test('回复编号稍后才可用时，旧片段、重复确认和过期确认都不能影响新一轮',async t=>{
  const f=await connected(t);
  f.output('started',1,{response_id:''});
  f.send(asr+'started');
  await until(()=>f.events('response.cancel').length===1);
  f.output('delta',1,{delta:sample()});
  f.send('response.canceled',{event_id:'ack-1'});
  f.output('started',2,{response_id:''});
  f.send(tts+'delta',{response_id:'r1',delta:sample()});
  f.output('delta',2,{delta:sample(-6000)});
  f.send('response.canceled',{event_id:'ack-1'});
  await until(()=>f.outputFrames.length>0);
  await delay(40);
  assert.equal(f.outputFrames.length,1);
  assert.ok(f.outputFrames[0].readInt16LE(160)<-5500);
  assert.equal(f.status().phase,'responding');
  f.send(asr+'started');
  await until(()=>f.events('response.cancel').length===2);
  f.send('response.canceled',{response_id:'r1',event_id:'late-1'});
  await delay(40);
  assert.equal(f.status().phase,'interrupting');
  f.send('response.canceled',{response_id:'r2',event_id:'ack-2'});
  await until(()=>f.status().phase==='listening');
  assert.equal(f.clears(),2);
});

test('模型快于播放时允许超过四秒待播，首帧立即送出且插话清空整段余音',async t=>{
  const f=await connected(t);
  f.output('started',1);
  f.send(tts+'delta',{delta:sample(5000,960*12)});
  await until(()=>f.outputFrames.length>0);
  for(let i=0;i<8;i++) f.send(tts+'delta',{delta:sample(5000,960*48)});
  f.output('done',1);
  await until(()=>!f.status().active || f.status().phase==='listening');
  assert.equal(f.status().issue,undefined);
  assert.ok(f.status().bufferedMs>4000);
  assert.ok(f.status().peakBufferedMs>=f.status().bufferedMs);
  const before=f.outputFrames.length;
  await until(()=>f.outputFrames.length>before+2);
  assert.equal(f.voice.interrupt(),true);
  assert.equal(f.status().bufferedMs,0);
  const cut=f.outputFrames.length;
  f.output('started',2);
  f.send(tts+'delta',{delta:sample(-6000,960*3)});
  f.output('done',2);
  await until(()=>f.outputFrames.length===cut+3);
  assert.ok(f.outputFrames.slice(cut).every(p=>p.readInt16LE(180)<-5000));
  assert.equal(f.status().interruptions,1);
});

test('传输层上行积压时独立停止，不误报本机回播卡住',async t=>{
  const f=await fakeSeed(t);
  let ws;
  const voice=new Realtime({...f.options,open:()=>ws=f.options.open()},
    {write:()=>true,pending:()=>0,clear:()=>true});
  t.after(()=>voice.stop());
  voice.start();
  await until(()=>voice.status().phase==='listening');
  Object.defineProperty(ws,'bufferedAmount',{get:()=>9000});
  voice.capture(Buffer.alloc(bytes));
  assert.equal(voice.status().issue,'backlog');
  assert.equal(voice.status().pressure,'upload');
  assert.equal(voice.status().peakBufferedMs,0);
});

test('异常超长回复仍有内存上限，和本机播放停滞分别报告',async t=>{
  const f=await connected(t);
  f.output('started',1);
  for(let i=0;i<17;i++)f.send(tts+'delta',{delta:sample(4000,960*100)});
  await until(()=>!f.status().active);
  assert.equal(f.status().issue,'backlog');
  assert.equal(f.status().pressure,'queue');
  assert.ok(f.status().peakBufferedMs<=30000);
  assert.equal(f.status().bufferedMs,0);
});

test('连续播放 2 秒长句并同时收音，按音频时间轴播放且没有丢帧或积压',async t=>{
  const f=await connected(t);
  const begin=performance.now();
  f.output('started',1);
  f.output('delta',1,{delta:sample(3500,960*100)});
  f.output('done',1);
  for (let i=0;i<100;i++) {
    const wait=begin+i*20-performance.now();
    if (wait>0) await delay(wait);
    f.voice.capture(probeFrame(i%20));
  }
  await until(()=>f.outputFrames.length===100 && f.status().uploaded+f.status().dropped===100);
  const elapsed=performance.now()-begin;
  assert.ok(elapsed>1850 && elapsed<2450,'实际用时 '+elapsed+' ms');
  assert.equal(f.status().dropped,0);
  assert.equal(f.status().bufferedMs,0);
  assert.equal(f.status().phase,'listening');
});

test('定时器迟到时先发已到期的队首，仍然限制每次唤醒最多一帧',async t=>{
  const f=await connected(t);
  let now=100;
  const timer=t.mock.method(performance,'now',()=>now);
  try {
    for (let i=0;i<4;i++) f.voice.capture(Buffer.alloc(bytes));
    assert.equal(f.status().uploaded,1);
    assert.equal(f.status().dropped,0);
    for (const [at,sent] of [[145,2],[156,3],[166,4],[178,5]]) {
      now=at;
      f.voice.capture(Buffer.alloc(bytes));
      assert.equal(f.status().uploaded,sent);
      assert.equal(f.status().dropped,0);
    }
    f.voice.stop();
  } finally { timer.mock.restore(); }
});
