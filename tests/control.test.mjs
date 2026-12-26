/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CallControl, parseBinding, restorePending } from '../src/control.ts';
import { fakeBridge } from './fake-bridge.mjs';
import { fakeMedia, until, pa } from './fake-media.mjs';
import { Media } from '../src/media.ts';

async function setup(t, patch = {}) {
  const f = await fakeBridge(t);
  const binding = { ...f.binding, ...patch };
  const cancel = new AbortController();
  t.after(() => cancel.abort());
  let journal = null;
  const host = { validateBinding: async () => true, persist: async value => { journal = value; } };
  const restart = () => new CallControl(binding, f.token, cancel.signal, host, restorePending(journal ?? {}));
  const control = restart();
  return { ...f, control, host, restart, cancel, journal: () => journal,
    act: op => control.act(op,control.status().revision) };
}

test('绑定缺省关闭，拒绝自拨、缺失会话或损坏的操作记录', async t => {
  const { binding } = await setup(t);
  assert.equal(parseBinding({}), null);
  assert.equal(parseBinding({...binding, autoAnswer:'true'}).autoAnswer,false);
  for (const bad of [{peerId:binding.selfId},{sessionId:' '},{peerId:null},{personaId:''},{port:80}]) {
    assert.throws(() => parseBinding({...binding,...bad}));
  }
  assert.throws(() => restorePending({ action:'dial', key:'bad' }));
});

test('来电接听、接通和挂断必须依次得到桥端确认，重复操作合并', async t => {
  const {control,state,commands,incoming,act,journal} = await setup(t);
  state.call = {...incoming};
  await control.poll();
  assert.deepEqual(control.status().actions,['accept','reject']);
  await Promise.all([act('accept'),act('accept'),act('reject')]);
  assert.equal(commands.length,1);
  assert.equal(commands[0].callId,incoming.id);
  assert.equal(commands[0].operation,'accept');
  assert.equal(control.status().phase,'ringing');
  assert.match(control.status().message,/已提交/);
  assert.equal(journal().action,'accept');
  state.call.phase = 'connected';
  await control.poll();
  assert.equal(journal(), null);
  assert.deepEqual(control.status().actions,['hangup']);
  await act('hangup');
  assert.equal(control.status().phase,'connected');
  assert.deepEqual(control.status().actions,[]);
  state.call.phase = 'ended';
  await control.poll();
  assert.equal(control.status().phase,'ended');
  assert.equal(journal(), null);
  assert.deepEqual(commands.map(x=>x.operation),['accept','hangup']);
});

test('点击时对方已经取消或来电已替换，旧按钮不会作用于新来电', async t => {
  const {control,state,incoming,commands,act} = await setup(t);
  state.call = {...incoming};
  await control.poll();
  state.call.id = 'next';
  assert.equal((await act('accept')).attempted,false);
  state.call.phase = 'ended';
  assert.equal((await act('reject')).attempted,false);
  assert.equal(commands.length,0);
});

test('自动接听只响应启动后新到的可确认私聊语音，重复轮询只发一次', async t => {
  const { control,state,commands,incoming } = await setup(t,{autoAnswer:true});
  state.call = {...incoming};
  await control.poll();
  await control.poll();
  assert.equal(commands.length,0);
  for (const patch of [{peerUin:'999999'}, {callerUin:'999999'}, {peerUin:null},
    {media:'video'},{media:'screen'},{kind:'group'},{acceptReady:false},{peerIdentitySource:null}]) {
    state.call = {...incoming, id:'new',...patch};
    await control.poll();
    assert.deepEqual(control.status().actions,[]);
  }
  assert.equal(commands.length,0);
  state.call = {...incoming, id:'new'};
  await control.poll();
  await control.poll();
  assert.equal(commands.length,1);
  assert.equal(commands[0].operation,'accept');
  assert.equal(commands[0].callId,'new');
});

test('拨号只使用绑定好友且只发语音，不把已提交视为接通', async t => {
  const {control,commands,state,binding,outgoing,act,journal} = await setup(t);
  await control.poll();
  await act('dial');
  assert.equal(control.status().phase,'idle');
  assert.deepEqual(control.status().actions,[]);
  assert.deepEqual(commands,[{operation:'dial',peerUin:binding.peerId,media:'audio',requestId:commands[0].requestId}]);
  assert.match(commands[0].requestId,/^[0-9a-f-]{36}$/);
  state.call = {...outgoing};
  await control.poll();
  assert.equal(journal(),null);
  state.call.phase='calling';
  await control.poll();
  assert.deepEqual(control.status().actions,['hangup']);
  state.call.phase='connected';
  await control.poll();
  assert.equal(control.status().phase,'connected');
});

test('未授权拨号、能力被撤销或会话无效时停止操作', async t => {
  const {control,commands,state,incoming,act,capabilities,host} = await setup(t,{allowDial:false});
  await control.poll();
  await act('dial');
  state.call={...incoming};
  await control.poll();
  capabilities['private.accept'].status='unavailable';
  await act('accept');
  assert.deepEqual(control.status().actions,['reject']);
  capabilities['private.accept'].status='supported';
  await control.poll();
  host.validateBinding=async () => false;
  await act('accept');
  assert.equal(control.status().phase,'locked');
  assert.equal(commands.length,0);
});

for (const change of ['账号','控制桥','媒体进程','事件回退']) test(change+' 改变后锁定，拒绝旧操作', async t => {
  const {control,state,commands,act} = await setup(t);
  await control.poll();
  if (change==='账号') state.selfId='888888';
  if (change==='控制桥') state.bootId='boot-b';
  if (change==='媒体进程') state.host.bootId='av-b';
  if (change==='事件回退') state.eventSeq=0;
  await act('dial');
  assert.equal(control.status().phase,'locked');
  await control.poll();
  assert.equal(control.status().phase,'locked');
  assert.equal(commands.length,0);
});

test('回执错误或丢失后重载仍不重拨，持久记录不含账号和令牌', async t => {
  const {control,controller,commands,restart,act,journal,binding,token} = await setup(t);
  const original = controller.control;
  controller.control=(op,body) => ({...original(op,body),requestId:'mismatch'});
  await control.poll();
  await act('dial');
  assert.match(control.status().message,/待核对/);
  const next = restart();
  await next.poll();
  await next.act('dial',next.status().revision);
  assert.equal(commands.length,1);
  for (const value of [binding.selfId,binding.peerId,token]) {
    assert.ok(!JSON.stringify([journal(),next.status()]).includes(value));
  }
});

test('停用和写入失败均阻止发出指令',async t => {
  for (const cancelled of [true,false]) {
    const {control,host,commands,act,cancel}=await setup(t);
    await control.poll();
    host.persist=async () => { if (cancelled) cancel.abort(); else throw Error('disk'); };
    await act('dial');
    assert.deepEqual(commands,[]);
    assert.equal(control.status().phase,cancelled?'stopped':'locked');
  }
});

test('原生报告就绪仍校验设备明细，接听前线路改变只保留拒接，通话中仍能挂断',async t=>{
  const {state,control,incoming,commands,act}=await setup(t);
  const audio=state.host.audioRouting, selection=audio.selection;
  state.call={...incoming};
  for (const input of [null,{...selection.input,id:0},{...selection.input,name:'Microphone (Realtek)'},
    {...selection.input,name:'CABLE Output (VB-Audio Virtual Cable)'},selection.output]) {
    audio.selection=selection;
    await control.poll();
    assert.ok(control.status().actions.includes('accept'));
    audio.selection={...selection,input};
    assert.equal((await act('accept')).attempted,false);
    assert.deepEqual(control.status().actions,['reject']);
    assert.ok(!JSON.stringify(control.status()).includes('Realtek'));
  }
  delete state.host.audioRouting;
  state.call.phase='connected';
  await control.poll();
  assert.deepEqual(control.status().actions,['hangup']);
  assert.equal(commands.length,0);
  assert.equal((await act('hangup')).attempted,true);
});

test('控制先接通、媒体稍后同步，仍能接收首帧，通话指令只发一次',async t=>{
  const b=await setup(t);
  b.state.call={...b.incoming};
  b.state.host.audioRouting.selection={
    input:{id:12,name:'CABLE-B Output (VB-Audio Cable B)'},
    output:{id:34,name:'CABLE-A Input (VB-Audio Cable A)'},
  };
  const routes={inputDevice:pa('CABLE-A Output (VB-Audio Cable A)'),outputDevice:pa('CABLE-B Input (VB-Audio Cable B)')};
  const f=await fakeMedia(t,{bridge:b,call:{state:'ringing'},routes});
  const config={...f.config,receiveLine:'CABLE-A',sendLine:'CABLE-B'};
  const media=b.host.media=new Media(config,b.binding.selfId,b.binding.peerId);
  t.after(()=>media.close());
  await b.control.poll();
  assert.equal((await b.act('accept')).attempted,true);
  assert.equal(f.opened(),0);
  b.state.call.phase='connected';
  await b.control.poll();
  const delay=setTimeout(()=>{f.call.state='connected';},250);
  const capture=setInterval(()=>f.capture(),20);
  t.after(()=>{clearTimeout(delay);clearInterval(capture);});
  await until(()=>['ready','blocked','offline'].includes(media.status().phase));
  assert.equal(media.status().phase,'ready');
  assert.equal(f.opened(),1);
  assert.equal(b.commands.length,1);
  b.state.host.audioRouting.selection.input.name='Microphone (Realtek)';
  await b.control.poll();
  assert.equal(media.status().phase,'waiting');
  assert.deepEqual(b.control.status().actions,['hangup']);
});

test('呼叫前只读媒体桥，换号或已有通话时不拨号，不打开设备',async t=>{
  const {control,host,binding,commands,act}=await setup(t);
  const f=await fakeMedia(t,{builtin:true});
  const media=host.media=new Media(f.config,binding.selfId,binding.peerId);
  t.after(()=>media.close());
  await control.poll();
  assert.equal((await act('dial')).attempted,false);
  f.control.calls.clear();
  f.account.selfId='10000009';
  assert.equal((await act('dial')).attempted,false);
  assert.equal(commands.length,0);
  f.account.selfId=binding.selfId;
  assert.equal((await act('dial')).attempted,true);
  assert.equal(f.opened(),0);
  assert.equal(commands.length,1);
});

test('媒体桥必须确认同一次来电，错配后不自动补接，人工复核后可接听',async t=>{
  const {state,control,incoming,commands,act,host,binding}=await setup(t,{autoAnswer:true});
  const f=await fakeMedia(t,{call:{state:'ringing',targetId:'10000009'}});
  const media=host.media=new Media(f.config,binding.selfId,binding.peerId);
  t.after(()=>media.close());
  await control.poll();
  state.call={...incoming};
  await control.poll();
  assert.match(control.status().message,/媒体桥/);
  f.call.targetId=binding.peerId;
  await control.poll();
  assert.equal(commands.length,0);
  f.call.id='old-boot:0:incoming-a';
  assert.equal((await act('accept')).attempted,false);
  f.call.id='boot-a:0:incoming-a';
  assert.equal((await act('accept')).attempted,true);
  assert.equal(f.opened(),0);
  assert.equal(commands.length,1);
});

test('原生路由与媒体桥配置不相符时禁止拨号和接听',async t=>{
  const {control,state,incoming,host,binding}=await setup(t);
  const f=await fakeMedia(t);
  const media=host.media=new Media({...f.config,sendLine:'CABLE-B'},binding.selfId,binding.peerId);
  t.after(()=>media.close());
  await control.poll();
  assert.deepEqual(control.status().actions,[]);
  state.call={...incoming};
  await control.poll();
  assert.deepEqual(control.status().actions,['reject']);
  assert.equal(f.opened(),0);
});

test('音频未就绪时不接听不外拨，未知版本禁止控制',async t => {
  const {state,control,incoming,commands,act}=await setup(t,{autoAnswer:true});
  state.host.routeReady=false;
  await control.poll();
  assert.deepEqual(control.status().actions,[]);
  state.call={...incoming};
  await control.poll();
  assert.deepEqual(control.status().actions,['reject']);
  await act('accept');
  state.host.routeReady=true;
  state.host.nativeProfile.id='unverified';
  await control.poll();
  assert.deepEqual(control.status().actions,[]);
  assert.deepEqual(commands,[]);
});

test('桥已接收拨号但网络中断，不盲目重试，确认拨出后可以挂断',async t => {
  const {control,commands,act,controller,state,outgoing,disconnect}=await setup(t);
  const original=controller.control;
  controller.control=(op,body)=>{
    const result=original(op,body);
    disconnect();
    return result;
  };
  await control.poll();
  await act('dial');
  assert.match(control.status().message,/待核对/);
  await act('dial');
  await control.poll();
  assert.equal(commands.length,1);
  state.call={...outgoing,phase:'calling'};
  await control.poll();
  assert.deepEqual(control.status().actions,['hangup']);
});

test('通话失败后只有 QQ 确认清理完毕才允许重新拨号',async t => {
  const {control,state,outgoing,act}=await setup(t);
  await control.poll();
  await act('dial');
  state.call={...outgoing,phase:'error',nativeTeardownUnknown:true};
  await control.poll();
  assert.deepEqual(control.status().actions,['hangup']);
  state.call.nativeTeardownUnknown=false;
  await control.poll();
  assert.deepEqual(control.status().actions,['dial']);
});

test('网页取消在途请求后不会继续提交',async t => {
  const {control,commands,host,journal}=await setup(t);
  const page=new AbortController();
  const save=host.persist;
  host.persist=async value=>{await save(value);page.abort();};
  await control.poll();
  await control.act('dial',control.status().revision,page.signal);
  assert.deepEqual(commands,[]);
  assert.equal(journal(),null);
});
