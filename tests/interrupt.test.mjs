/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {Media} from '../src/media.ts';
import {defaults} from '../src/delivery.ts';
import {fakeSeed,asr,tts,sample} from './fake-seed.mjs';
import {fakeMedia,until} from './fake-media.mjs';

async function setup(t,options={}) {
  const bridge=await fakeMedia(t,options);
  const model=await fakeSeed(t);
  const media=new Media(bridge.config,bridge.account.selfId,bridge.call.targetId,undefined,
    {...model.options,delivery:{...defaults,interruption:'balanced'}});
  t.after(()=>media.close());
  media.sync(bridge.target);
  await until(()=>bridge.opened());
  const timer=setInterval(()=>bridge.capture(),20);
  t.after(()=>clearInterval(timer));
  await until(()=>media.canStartVoice());
  assert.ok(media.startVoice());
  await until(()=>model.times.length>0);
  const status=()=>media.status().voice;
  const speak=(value,frames)=>model.send(tts+'delta',{delta:sample(value,960*frames)});
  const user=(type,text='')=>model.send(asr+type,{item_id:'private-id',delta:text,transcript:text});
  return {bridge,model,media,status,speak,user};
}

test('提前合成的长句被插话清空，确认新回复实际播放后才报告接续',async t=>{
  let allow;
  const barrier=new Promise(resolve=>allow=resolve);
  t.after(()=>allow());
  const {bridge,model,status,speak,user}=await setup(t,{beforeClearAck:()=>barrier});
  model.output('started',1);
  for(let i=0;i<4;i++)speak(5000,100);
  model.output('done',1);
  await until(()=>status().phase==='listening' && bridge.writes.length>=32);
  assert.ok(status().replyPlayedMs>=500);
  assert.ok(status().bufferedMs>5000);
  const up=model.times.length;
  user('started');
  user('delta','嗯');
  await until(()=>status().evaluating);
  user('delta','，等一下');
  user('completed','换个话题');
  await until(()=>bridge.clears()===1);
  const cut=bridge.writes.length;
  const first=status().lastCut;
  assert.equal(first.source,'speech');
  assert.ok(first.decisionMs>=0);
  assert.ok(first.queuedMs>5000);
  assert.equal(first.clearMs,null);
  assert.equal(first.resumeMs,null);
  assert.equal(status().replyPlayedMs,0);
  assert.equal(model.events('response.cancel').length,0);
  speak(4500,12);
  model.output('started',2);
  speak(-6000,15);
  model.output('done',2);
  await wait(80);
  assert.equal(bridge.writes.length,cut);
  assert.equal(status().lastCut.resumeMs,null);
  allow();
  await until(()=>bridge.writes.length>=cut+15 && status().replyPlayedMs===300);
  assert.equal(bridge.writes.length,cut+15);
  assert.ok(bridge.writes.slice(cut).every(frame=>frame.data.readInt16LE(256)<-5000));
  assert.ok(model.times.length>up);
  const last=status().lastCut;
  assert.ok(Number.isInteger(last.clearMs) && last.clearMs>=60);
  assert.ok(last.resumeMs>=last.clearMs);
  assert.equal(first.clearMs,null);
  assert.equal(status().interruptions,1);
  assert.doesNotMatch(JSON.stringify(status()),/private|换个话题/);
  t.diagnostic(JSON.stringify({clears:bridge.clears(),...last,replayed:bridge.writes.length-cut}));
});

test('打断生成中的回答，迟到的回执、半帧和已取消的播放均不能确认接续',async t=>{
  const {bridge,model,status,speak,user,media}=await setup(t,{hold:true});
  model.output('started',1);
  speak(5000,48);
  await until(()=>bridge.writes.length===5);
  bridge.playback(bridge.writes[0].id);
  await until(()=>media.status().played===1);
  assert.equal(status().replyPlayedMs,20);
  user('started');
  user('delta','停');
  await until(()=>model.events('response.cancel').length===1 && bridge.clears()===1);
  const cut=bridge.writes.length;
  bridge.playback(bridge.writes[1].id);
  speak(5000,10);
  model.send('response.canceled',{response_id:'r1'});
  user('completed','换一个');
  model.output('started',2);
  speak(-5000,8);
  await until(()=>bridge.writes.length>=cut+3);
  bridge.playback(bridge.writes[cut].id,'cancelled');
  bridge.playback(bridge.writes[cut+1].id,'played',960);
  await wait(30);
  assert.equal(status().lastCut.resumeMs,null);
  assert.equal(status().packetPlayedMs,null);
  assert.equal(status().replyPlayedMs,0);
  bridge.playback(bridge.writes[cut+2].id);
  await until(()=>status().lastCut.resumeMs!==null);
  assert.equal(status().replyPlayedMs,20);
  assert.ok(Number.isInteger(status().packetPlayedMs));
  assert.equal(status().lastCut.source,'speech');
  assert.equal(bridge.clears(),1);
  assert.equal(media.interrupt(),true);
  assert.equal(status().lastCut.source,'manual');
  assert.equal(status().lastCut.resumeMs,null);
  media.sync(null);
  assert.equal(media.status().voice.lastCut,undefined);
});

test('短附和保留播放，云端取消单独标记，停用后不得伪报接续',async t=>{
  const {bridge,model,status,speak,user,media}=await setup(t);
  model.output('started',1);
  speak(4500,60);
  await until(()=>bridge.writes.length>3);
  user('started');
  user('delta','嗯');
  user('completed','嗯嗯');
  await until(()=>status().acknowledgments===1);
  assert.equal(status().lastCut,undefined);
  assert.equal(bridge.clears(),0);
  model.send('response.canceled',{response_id:'r1'});
  await until(()=>bridge.clears()===1);
  assert.equal(status().lastCut.source,'server');
  assert.equal(status().lastCut.decisionMs,null);
  assert.equal(status().lastCut.resumeMs,null);
  assert.equal(media.stopVoice(),true);
  assert.equal(status().lastCut.resumeMs,null);
});

test('新回答已开始后重放旧开始事件，旧的无编号音频和结束事件不能冒充新回答',async t=>{
  const {bridge,model,status,speak,user}=await setup(t);
  model.output('started',1);
  speak(5000,60);
  await until(()=>bridge.writes.length>=2);
  user('started');
  user('delta','先停一下');
  await until(()=>model.events('response.cancel').length===1 && bridge.clears()===1);
  const cut=bridge.writes.length;
  model.send('response.canceled',{response_id:'r1'});
  model.output('started',2);
  model.output('started',1);
  speak(5000,8);
  model.send(tts+'done');
  model.output('started',2);
  speak(-5500,4);
  model.output('done',2);
  await until(()=>bridge.writes.length>=cut+4);
  await wait(110);
  assert.equal(bridge.writes.length,cut+4);
  assert.ok(bridge.writes.slice(cut).every(frame=>frame.data.readInt16LE(256)<-5000));
  assert.notEqual(status().lastCut.resumeMs,null);
});

test('一轮语音仍在判断期间，服务端直接切换新回复也应记录停播与接续',async t=>{
  const {bridge,model,status,speak,user}=await setup(t);
  model.output('started',1);
  speak(5000,60);
  await until(()=>bridge.writes.length>=2);
  user('started');
  model.output('started',2);
  speak(-5500,12);
  model.output('done',2);
  await until(()=>bridge.writes.at(-1)?.data.readInt16LE(256)<0);
  assert.equal(status().interruptions,1);
  assert.equal(status().lastCut.source,'server');
  await until(()=>Number.isInteger(status().lastCut.resumeMs));
  assert.equal(model.events('response.cancel').length,0);
  assert.equal(bridge.clears(),1);
});
