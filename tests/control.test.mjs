/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CallControl, parseBinding, restorePending } from '../src/control.ts';
import { fakeBridge } from './fake-bridge.mjs';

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
