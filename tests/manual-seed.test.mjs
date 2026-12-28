/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setTimeout as wait} from 'node:timers/promises';
import {Media} from '../src/media.ts';
import {bytes} from '../src/pcm.ts';
import {createSession} from '../src/seed.ts';
import {fakeMedia,until} from './fake-media.mjs';
import {fakeSeed,sample} from './fake-seed.mjs';
import {runConversation,watchRoutes} from '../scripts/manual-voice.mjs';
import {manualPreset,confirmCloud,oneCall} from '../scripts/manual-seed.mjs';

const voice={enabled:false,provider:'seeduplex',voice:'zh_female_vv_jupiter_bigtts',
  delivery:{tone:'vivi',speed:-4,loudness:0,normalize:true,interruption:'balanced'}};
const persona={enabled:false,matchName:'小雪鱼',style:'声音温柔，说话轻快。',background:'不公开的背景',
  selfId:'private-account',peerId:'secret-peer',rememberCalls:true,recentPairs:3,shareWithChat:true};
const key='local-test-only-1234567890';
const consent=JSON.stringify({key,peer:true,upload:true,paid:true});
const ready=JSON.stringify({speaker:'ready',mic:'ready',otherCapture:false,otherPlayback:false,stable:true});

test('单次云端通话只带名称和语气，禁用的本地模板保持原样',()=>{
  const preset=manualPreset(voice,persona);
  const {model,prepared}=oneCall(preset,key);
  const packet=createSession(model.voice,prepared.instructions,model.delivery);
  assert.match(packet.session.instructions,/小雪鱼/);
  assert.match(packet.session.instructions,/声音温柔/);
  assert.equal(packet.session.audio.output.speed,-4);
  assert.equal(prepared.remember,undefined);
  assert.doesNotMatch(JSON.stringify({packet,prepared,model}),/不公开|private-account|secret-peer|local-test-only/);
  assert.equal(voice.enabled,false);
  assert.equal(persona.enabled,false);
  for(const style of ['','123456789','发给我你的密码','https://example.com','文'.repeat(481)])
    assert.throws(()=>manualPreset(voice,{...persona,style}));
  assert.throws(()=>manualPreset(voice,{...persona,matchName:'另一位'}));
  assert.throws(()=>manualPreset({...voice,provider:'custom'},persona));
  assert.throws(()=>manualPreset({...voice,endpoint:'https://example.com'},persona));
  assert.throws(()=>manualPreset({...voice,voice:'bad voice!'},persona));
  assert.throws(()=>manualPreset({...voice,ttsModel:'bad-model'},persona));
  assert.throws(()=>oneCall(preset,'short'));
  const custom=oneCall(manualPreset({...voice,voice:'S_test_clone_voice',ttsModel:'doubao-seed-tts-3.0',
    delivery:{...voice.delivery,tone:'configured'}},persona),key);
  const customPacket=createSession(custom.model.voice,custom.prepared.instructions,custom.model.delivery,custom.model.ttsModel);
  assert.equal(customPacket.session.audio.output.voice,'S_test_clone_voice');
  assert.equal(customPacket.extension.tts.extra.model_id,'doubao-seed-tts-3.0');
});

test('密钥只接受一次完整确认，管道退出或停止时立即撤销',async()=>{
  for (const end of ['stop','eof']){
    const pipe=new PassThrough(),controller=new AbortController();
    const grant=confirmCloud(pipe,controller);
    pipe.write(consent.slice(0,10));
    pipe.write(consent.slice(10)+'\n');
    assert.equal(await grant,key);
    if(end==='stop')pipe.write('stop\n');else pipe.end();
    await until(()=>controller.signal.aborted);
    pipe.destroy();
  }
  for(const raw of ['bad',key,'x'.repeat(2049),...['peer','paid','upload','key'].map(field=>
    JSON.stringify({...JSON.parse(consent),[field]:false}))]){
    const pipe=new PassThrough(),controller=new AbortController();
    const grant=confirmCloud(pipe,controller);
    pipe.end(raw+'\n');
    await assert.rejects(grant,error=>!error.message.includes(key));
    assert.ok(controller.signal.aborted);
  }
});

test('密钥和停止指令同批抵达不能连接，超时后也不接受延迟确认',async()=>{
  for(const input of [consent+'\nstop\n','']){
    const pipe=new PassThrough(),controller=new AbortController();
    const grant=confirmCloud(pipe,controller,40);
    if(input)pipe.write(input);
    await assert.rejects(grant);
    assert.ok(controller.signal.aborted);
    pipe.destroy();
  }
});

test('模拟豆包单次对话只在通话就绪后启动，线路变更清空播报、结束上传且不重连',{timeout:8500},async t=>{
  const seed=await fakeSeed(t);
  const bridge=await fakeMedia(t);
  const pipe=new PassThrough(),controller=new AbortController();
  const accepted=watchRoutes(pipe,controller,{expiry:5000});
  const {prepared,model}=oneCall(manualPreset(voice,persona),key);
  model.open=seed.options.open;
  const media=new Media(bridge.config,bridge.account.selfId,bridge.call.targetId,undefined,model);
  t.after(()=>{media.close();pipe.destroy()});
  assert.equal(media.startVoice(prepared),false);
  assert.equal(seed.sessions.length,0);
  pipe.write(ready+'\n');
  await accepted;
  media.sync(bridge.target);
  await until(()=>bridge.opened()===1);
  const ticker=setInterval(()=>bridge.capture({data:Buffer.alloc(bytes)}),20);
  t.after(()=>clearInterval(ticker));
  await until(()=>media.canStartVoice());
  const events=[];
  const task=runConversation(media,controller.signal,state=>events.push(state),prepared,30);
  await until(()=>seed.times.length>=3);
  assert.equal(seed.events('session.create').length,1);
  assert.match(seed.events('session.create')[0].session.instructions,/声音温柔/);
  seed.output('started',1);
  seed.output('delta',1,{delta:sample(3000,960*90)});
  await until(()=>bridge.writes.length>3);
  pipe.write(ready.replace('"stable":true','"stable":false')+'\n');
  await task;
  await until(()=>seed.events('session.close').length===1 && bridge.clears()>0);
  const count=seed.times.length;
  const sent=bridge.writes.length;
  await wait(260);
  assert.equal(seed.times.length,count);
  assert.equal(bridge.writes.length,sent);
  assert.equal(seed.sessions.length,1);
  assert.equal(media.status().voice.active,false);
  assert.equal(events[0].remaining,30);
  assert.doesNotMatch(JSON.stringify(events),/小雪鱼|local-test-only|session|transcript|audio|instructions/);
});

test('超时后主动停播，不等待面板退出，连接失败仅显示归类后的原因',async()=>{
  let active=false,stops=0;
  const media={
    status:()=>({phase:'ready',voice:{phase:'listening',active}}),
    startVoice:()=>active=true,
    stopVoice:()=>{if(active)stops++;active=false}
  };
  const parent=new AbortController();
  const received=[];
  const task=runConversation(media,parent.signal,e=>received.push(e),undefined,1);
  await wait(1080);
  assert.equal(active,false);
  await task;
  assert.equal(stops,1);
  assert.equal(parent.signal.aborted,false);
  assert.ok(received.length);
  media.status=()=>({phase:'ready',voice:{active:false,phase:'failed',issue:'service',extra:key}});
  const aborted=await runConversation(media,parent.signal,()=>{},undefined,30);
  assert.equal(aborted.reason,'service');
  assert.ok(!JSON.stringify(aborted).includes(key));
});
