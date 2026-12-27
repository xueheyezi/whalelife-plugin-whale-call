/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {PassThrough} from 'node:stream';
import {Media} from '../src/media.ts';
import {bytes,probeFrame} from '../src/pcm.ts';
import {fakeMedia,until} from './fake-media.mjs';
import {rehearsal,watchRoutes,runConversation} from '../scripts/manual-voice.mjs';

const healthy={speaker:'ready',mic:'ready',otherCapture:false,otherPlayback:false,stable:true};
const tick=(stream,state=healthy)=>stream.write(JSON.stringify(state)+'\n');

test('线路没有核对成功前不发声，静音、混用、会话更换、监视失败均立即结束',async()=>{
  for(const failure of [{mic:'muted'},{speaker:'other'},{mic:'multiple'},{otherCapture:true},
      {stable:false},{mic:'idle'},{otherPlayback:true}]) {
    const pipe=new PassThrough(),abort=new AbortController();
    const ready=watchRoutes(pipe,abort);
    tick(pipe);
    await ready;
    assert.equal(abort.signal.aborted,false);
    tick(pipe,{...healthy,...failure});
    await until(()=>abort.signal.aborted);
    tick(pipe);
    assert.equal(abort.signal.aborted,true);
    pipe.destroy();
  }
  for(const invalid of ['invalid','{}',JSON.stringify({...healthy,stable:undefined})]){
    const pipe=new PassThrough(),abort=new AbortController();
    const ready=watchRoutes(pipe,abort);
    pipe.end(invalid+'\n');
    await assert.rejects(ready);
    assert.equal(abort.signal.aborted,true);
  }
});

test('线路检查停更或进程退出后终止，不能靠过期状态继续通话',async()=>{
  for(const mode of ['stall','exit']){
    const pipe=new PassThrough(),abort=new AbortController();
    const ready=watchRoutes(pipe,abort,{startup:500,expiry:80});
    tick(pipe);
    await ready;
    if(mode==='exit')pipe.end();
    await until(()=>abort.signal.aborted,1000);
    pipe.destroy();
  }
});

const clip=sign=>{const data=Buffer.alloc(960*135);data.fill(Buffer.from(sign>0?[0,10]:[0,246]));return data};

test('本机双工演练通过媒体桥，短噪声不触发，插话清掉旧音频，下一句从头播，结束不再收发',{timeout:11000},async t=>{
  const bridge=await fakeMedia(t);
  const abort=new AbortController();
  const events=[];
  const model=rehearsal([clip(1),clip(-1)]);
  const media=new Media(bridge.config,bridge.account.selfId,bridge.call.targetId,undefined,model);
  t.after(()=>media.close());
  media.sync(bridge.target);
  await until(()=>bridge.opened()>0);
  let loud=false,index=0;
  const ticker=setInterval(()=>{
    bridge.capture({data:loud?probeFrame(index++%20):Buffer.alloc(bytes)});
  },20);
  t.after(()=>clearInterval(ticker));
  await until(()=>media.canStartVoice());
  const running=runConversation(media,abort.signal,event=>events.push(event));
  await until(()=>media.status().voice.phase==='listening');
  loud=true;
  await wait(35);
  loud=false;
  await wait(480);
  assert.equal(bridge.writes.length,0);
  loud=true;
  await wait(460);
  loud=false;
  await until(()=>bridge.writes.length>10);
  assert.ok(bridge.writes[6].data.readInt16LE(500)>0);
  loud=true;
  await until(()=>bridge.clears()>=1,1800);
  await wait(240);
  loud=false;
  const start=bridge.writes.length;
  await until(()=>bridge.writes.length>start+6);
  assert.ok(bridge.writes.slice(start).every(frame=>frame.data.readInt16LE(500)<0));
  assert.ok(media.status().voice.interruptions>=1);
  abort.abort();
  const summary=await running;
  assert.equal(summary.interruptions,1);
  const total=bridge.writes.length;
  await wait(160);
  assert.equal(bridge.writes.length,total);
  assert.equal(media.status().voice.active,false);
  assert.ok(events.length);
  assert.ok(!JSON.stringify(events).match(/session|token|instructions|transcript|base64/));
});

test('已停止的面板不能启动语音，空白配置与残缺样本会被拒绝',async()=>{
  let opened=false;
  const abort=new AbortController();
  abort.abort();
  await assert.rejects(runConversation({startVoice(){opened=true}},abort.signal,()=>{}));
  assert.equal(opened,false);
  assert.throws(()=>rehearsal([]));
  assert.throws(()=>rehearsal([Buffer.alloc(3),clip(1)]));
});
