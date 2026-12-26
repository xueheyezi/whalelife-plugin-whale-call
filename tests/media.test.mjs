/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {Media, checkRoutes, mediaOptions} from '../src/media.ts';
import {bytes, createEchoFilter, probeFrame, rmsDb} from '../src/pcm.ts';
import {measureEcho} from './synthetic.ts';
import {fakeMedia, pa, virtual, until} from './fake-media.mjs';
import {fakeSeed, asr, sample} from './fake-seed.mjs';

async function connect(t,opts={}) {
  const f=await fakeMedia(t,opts);
  const captured=[];
  const media=new Media(mediaOptions(f.config,f.config.token,6110),f.account.selfId,'10000002',
    pcm=>captured.push(pcm),opts.voice);
  t.after(()=>media.close());
  media.sync(f.target);
  const status=()=>media.status();
  const ready=async()=>{
    await until(()=>f.opened()>0);
    await until(()=>{
      if (status().phase==='ready') return true;
      if (status().phase!=='checking') throw Error('连接失败 '+status().phase);
      f.capture();
      return false;
    });
  };
  return {...f,media,status,ready,captured};
}

test('只允许两组方向正确的 WASAPI 虚拟线，拒绝真实麦克风、默认设备和同线回环',()=>{
  const config={receiveLine:'CABLE',sendLine:'CABLE-A'};
  assert.ok(checkRoutes(virtual,config));
  for(const inputDevice of ['default',pa('麦克风 (Realtek)'),pa('CABLE Input (VB-Audio Cable)'),
      pa('CABLE-A Output (VB-Audio Cable A)'),pa('CABLE Output (VB-Audio Cable)','MME')]){
    assert.equal(checkRoutes({...virtual,inputDevice},config),false);
  }
  assert.throws(()=>mediaOptions({...config,sendLine:'CABLE'},'a'.repeat(32),6110));
  assert.throws(()=>mediaOptions({...config,port:6110},'a'.repeat(32),6110));
});

test('AEC3 对合成回声有效，双讲时仍有输出，释放后拒绝处理',async()=>{
  const bench=await measureEcho();
  assert.ok(bench.reductionDb>=12 && bench.nearGainDb>-6,JSON.stringify(bench));
  const echo=await createEchoFilter();
  assert.throws(()=>echo.process(Buffer.alloc(4)));
  echo.close();
  echo.close();
  assert.throws(()=>echo.process(Buffer.alloc(bytes)));
  assert.equal(rmsDb(Buffer.alloc(bytes)),-90);
});

test('双向传输独立，收到音频不会自动回放，按播放回执计数',async t=>{
  const f=await connect(t);
  await f.ready();
  const before=f.captured.length;
  f.capture({data:probeFrame(1)});
  await until(()=>f.captured.length>before);
  assert.equal(f.writes.length,0);
  assert.equal(f.captured.at(-1).length,bytes);
  assert.equal(f.media.write(probeFrame(4)),true);
  await until(()=>f.status().played===1);
  assert.deepEqual(f.writes[0].data,probeFrame(4));
  assert.equal(f.status().pendingMs,0);
  assert.ok(!JSON.stringify(f.status()).includes(f.config.token));
});

test('回执计时只采纳完整播放，迟到帧、清空和切换通话互不污染',async t=>{
  const f=await connect(t,{hold:true,builtin:true,beforeClearAck:()=>delay(30)});
  await f.ready();
  assert.equal(f.status().playbackP95Ms,null);
  assert.ok(f.media.write(probeFrame(1)));
  await until(()=>f.writes.length===1);
  await delay(30);
  f.playback(f.writes[0].id);
  await until(()=>f.status().played===1);
  const playback=f.status().playbackP95Ms;
  assert.ok(playback>=20);
  assert.ok(f.media.write(probeFrame(2)));
  await until(()=>f.writes.length===2);
  assert.ok(f.media.clear());
  assert.equal(f.status().clearAckMs,null);
  f.playback(f.writes[1].id);
  await until(()=>f.status().clearAckMs!==null);
  assert.ok(f.status().clearAckMs>=20);
  assert.equal(f.status().playbackP95Ms,playback);
  f.media.sync(null);
  assert.equal(f.status().playbackP95Ms,null);
  assert.equal(f.status().clearAckMs,null);
});

test('积压到 100 ms 暂停写入，清空播放后忽略旧回执',async t=>{
  const f=await connect(t,{hold:true});
  await f.ready();
  for(let i=0;i<5;i++) assert.ok(f.media.write(probeFrame(i)));
  assert.equal(f.status().pendingMs,100);
  assert.equal(f.media.write(probeFrame(5)),false);
  await until(()=>f.writes.length===5);
  assert.equal(f.media.clear(),true);
  assert.equal(f.media.write(probeFrame(6)),false);
  await until(()=>f.clears()===1);
  f.playback(f.writes[0].id);
  await delay(40);
  assert.equal(f.status().played,0);
  assert.equal(f.status().pendingMs,0);
  assert.equal(f.media.write(probeFrame(6)),true);
});

test('预检遇到错号、错通话、群通话、静音或未接通时不建立媒体流',async t=>{
  for(const call of [{targetId:'10000009'},{id:'other:0:incoming-a'},{id:'boot-a:0:other'},
      {kind:'group'},{muted:true},{state:'ringing'},{direction:'outgoing'}]) {
    const f=await connect(t,{call});
    await until(()=>f.status().phase==='blocked');
    assert.equal(f.opened(),0);
    assert.equal(f.media.testTone(),false);
  }
});

test('媒体桥鉴权失败报告离线，不泄露凭据或连接流',async t=>{
  const f=await fakeMedia(t);
  const token='bad-key-'.repeat(6);
  const media=new Media({...f.config,token},f.account.selfId,'10000002');
  t.after(()=>media.close());
  media.sync(f.target);
  await until(()=>media.status().phase==='offline');
  assert.equal(f.opened(),0);
  assert.ok(!JSON.stringify(media.status()).includes(token));
});

test('等媒体同步时挂断或桥更换连接序号，绝不补开旧流',async t=>{
  for (const hangup of [true,false]) {
    const f=await connect(t,{builtin:true,call:{state:'connecting'}});
    await delay(100);
    assert.equal(f.status().phase,'checking');
    if (hangup) f.media.sync(null);
    else f.call.id='boot-a:1:incoming-a';
    f.call.state='connected';
    await delay(175);
    assert.equal(f.status().phase,hangup?'waiting':'blocked');
    assert.equal(f.opened(),0);
  }
});

test('线路配置与预期不一致时丢弃音频并关闭连接',async t=>{
  const f=await connect(t,{routes:{inputDevice:pa('物理麦克风')}});
  await until(()=>f.status().phase==='blocked');
  f.capture();
  assert.equal(f.captured.length,0);
  assert.equal(f.media.write(probeFrame(0)),false);
});

test('乱序重复帧不回放，缺帧计数，错误格式停流',async t=>{
  const f=await connect(t);
  await f.ready();
  const count=f.captured.length;
  f.capture({sequence:99});
  f.capture({sequence:99});
  f.capture({sequence:10});
  f.capture({sequence:101});
  await until(()=>f.captured.length===count+2);
  assert.ok(f.status().gaps>0);
  f.capture({sequence:102,data:Buffer.alloc(4)});
  await until(()=>f.status().phase==='blocked');
  assert.equal(f.captured.length,count+2);
});

test('挂断立即终止测试音，拒收延迟帧',async t=>{
  const f=await connect(t);
  await f.ready();
  assert.ok(f.media.testTone());
  assert.equal(f.media.testTone(),false);
  await until(()=>f.writes.length>0);
  f.call.state='ended';
  f.control.emit('call',f.call);
  await until(()=>f.status().phase!=='ready');
  const length=f.writes.length;
  const captures=f.captured.length;
  await delay(90);
  assert.equal(f.writes.length,length);
  assert.ok(length<20);
  assert.equal(f.captured.length,captures);
  assert.equal(f.media.write(probeFrame(2)),false);
});

test('断开重置统计，不复用旧通话的消息或音频',async t=>{
  const f=await connect(t);
  await f.ready();
  f.media.sync(null);
  assert.equal(f.status().received,0);
  assert.equal(f.status().phase,'waiting');
  f.media.close();
  f.media.sync(f.target);
  assert.equal(f.media.testTone(),false);
});

test('通话中对端身份改变立即关闭，延迟到达的语音不能送入新会话',async t=>{
  const f=await connect(t);
  await f.ready();
  const previous=f.captured.length;
  f.call.targetId='10000009';
  f.control.emit('call',f.call);
  f.capture({data:probeFrame(5)});
  await until(()=>f.status().phase==='blocked');
  assert.equal(f.captured.length,previous);
  assert.equal(f.media.write(probeFrame(3)),false);
});

test('无音频输入超过三秒时断开媒体桥，拒绝继续发声',async t=>{
  const f=await connect(t);
  await f.ready();
  await until(()=>f.status().phase==='offline',4600);
  assert.equal(f.status().inputDb,-90);
  assert.equal(f.media.testTone(),false);
});

test('同一媒体实例换通话后拒绝旧 ID 的帧',async t=>{
  const f=await connect(t,{builtin:true});
  await f.ready();
  const previous=f.captured.length;
  f.media.sync(null);
  await delay(50);
  f.call.id='boot-a:0:incoming-b';
  f.media.sync({...f.target,call:'incoming-b'});
  await until(()=>f.opened()===2);
  await f.ready();
  assert.ok(f.captured.length>previous);
  const clean=f.captured.length;
  f.capture({callId:'boot-a:0:incoming-a',data:probeFrame(9)});
  await until(()=>f.status().phase==='blocked');
  assert.equal(f.captured.length,clean);
});

test('插话后模型先恢复，桥端清空较慢时等待其确认，旧回执无法污染新播放',async t=>{
  const s=await fakeSeed(t);
  const ack=Promise.withResolvers();
  const f=await connect(t,{builtin:true,voice:s.options,hold:true,beforeClearAck:()=>ack.promise});
  await f.ready();
  assert.ok(f.media.startVoice());
  await until(()=>f.status().voice.phase==='listening');
  s.output('started',1);
  s.output('delta',1,{delta:sample(9000,960*18)});
  await until(()=>f.writes.length===5);
  assert.equal(f.status().pendingMs,100);
  s.send(asr+'started');
  await until(()=>f.clears()===1 && s.events('response.cancel').length===1);
  s.send('response.canceled');
  s.output('started',2);
  s.output('delta',2,{delta:sample(-6000)});
  s.output('done',2);
  await until(()=>f.status().voice.bufferedMs===40);
  for (const old of f.writes) f.playback(old.id);
  await delay(60);
  assert.equal(f.writes.length,5);
  assert.equal(f.status().played,0);
  assert.equal(f.status().pendingMs,0);
  ack.resolve();
  await until(()=>f.writes.length===7);
  assert.ok(f.writes.slice(5).every(w=>w.data.readInt16LE(144)<-5500));
  assert.equal(f.status().pendingMs,40);
});

test('挂断时停止双向音频，再次接通不沿用同意状态或前次音频',async t=>{
  const s=await fakeSeed(t);
  const f=await connect(t,{builtin:true,voice:s.options});
  assert.equal(f.media.startVoice(),false);
  await f.ready();
  assert.ok(f.media.startVoice());
  await until(()=>f.status().voice.phase==='listening');
  f.capture({data:probeFrame(2)});
  s.output('started',1);
  s.output('delta',1,{delta:sample(5000,960*50)});
  await until(()=>s.times.length>0 && f.writes.length>0);
  f.call.state='ended';
  f.control.emit('call',f.call);
  f.capture({data:probeFrame(8)});
  await until(()=>f.status().phase==='blocked' && s.events('session.close').length===1);
  await until(()=>f.clears()===1);
  const prev=f.writes.length;
  assert.equal(s.times.length,1);
  f.call.state='connected';
  f.call.id='boot-a:0:incoming-b';
  f.media.sync({...f.target,call:'incoming-b'});
  await until(()=>f.opened()===2);
  await f.ready();
  assert.equal(f.status().voice.phase,'idle');
  await delay(50);
  assert.equal(f.writes.length,prev);
  assert.equal(s.sessions.length,1);
  assert.equal(s.times.length,1);
  assert.ok(f.media.startVoice());
  await until(()=>f.status().voice.phase==='listening');
  s.output('started',1);
  s.output('delta',1,{delta:sample(-5000)});
  s.output('done',1);
  await until(()=>f.writes.length===prev+2);
  assert.ok(f.writes.slice(prev).every(w=>w.data.readInt16LE(144)<-4500));
});
