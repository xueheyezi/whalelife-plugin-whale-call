/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {fakeSeed} from './fake-seed.mjs';
import {until} from './fake-media.mjs';
import {confirmCloud,checkSession} from '../scripts/manual-seed.mjs';

const marker='private-service-marker';
const signal=()=>new AbortController().signal;

test('只验连接与正式通话的授权互不通用，停止和过期管道不准连接',async()=>{
  const probe={key:marker,probe:true,paid:true};
  const live={key:marker,peer:true,upload:true,paid:true};
  const sample={key:marker,sample:true,paid:true};
  for (const [scope,body,allowed] of [
    ['probe',probe,true],['probe',live,false],['call',probe,false],
    ['probe',{...probe,paid:false},false],['probe',{...probe,upload:true},false],
    ['unknown',probe,false],
    ['sample',sample,true],['sample',probe,false],['sample',live,false],
    ['call',sample,false],['probe',sample,false],['sample',{...sample,paid:false},false],
  ]){
    const pipe=new PassThrough(),controller=new AbortController();
    const granted=confirmCloud(pipe,controller,500,scope);
    pipe.write(JSON.stringify(body)+'\n');
    if(allowed)assert.equal(await granted,marker);
    else await assert.rejects(granted);
    pipe.destroy();
  }
});

test('只验连接只发创建和关闭，等待关闭回执，不发声音或私人设定',async t=>{
  const fake=await fakeSeed(t);
  const result=await checkSession(fake.options,signal());
  assert.equal(result.reason,'verified');
  assert.ok(result.connectMs>=0);
  assert.deepEqual(fake.input.map(e=>e.type),['session.create','session.close']);
  const session=fake.input[0].session;
  assert.equal(session.model,'1.2.6.1');
  assert.equal(session.audio.output.voice,'test_voice');
  assert.doesNotMatch(JSON.stringify(fake.input),/小雪鱼|此前电话|最近私聊|共同背景/);
  assert.doesNotMatch(JSON.stringify(result),/session|temporary|key|instructions/);
  assert.equal(fake.sessions.length,1);
});

test('服务端握手被拒时分清密钥、权限、限流和服务异常，不展示原始内容',async t=>{
  for(const [code,expected] of [[400,'request'],[401,'auth'],[403,'permission'],[429,'rate'],[502,'server'],[302,'network']]){
    const server=createServer();
    let requests=0;
    server.on('upgrade',(_req,socket)=>{
      requests++;
      socket.end('HTTP/1.1 '+code+' Denied\r\nConnection: close\r\n\r\n'+marker);
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>server.close());
    const url='ws://127.0.0.1:'+server.address().port;
    const result=await checkSession({voice:'test',open:()=>new WebSocket(url)},signal());
    assert.deepEqual(result,{reason:expected,connectMs:null});
    assert.equal(requests,1);
  }
});

test('服务拒绝音色、并发限制、未知错误只返回固定分类',async t=>{
  for(const [detail,expected] of [['ClientError:InvalidSpeaker','speaker'],['ExceededConcurrentDurationLimit','rate'],['CustomFailure','service']]){
    const fake=await fakeSeed(t,{manual:true});
    const checked=checkSession(fake.options,signal());
    await until(()=>fake.input.length===1);
    fake.send('error',{error:{code:55000001,message:detail+' '+marker}});
    assert.deepEqual(await checked,{reason:expected,connectMs:null});
    assert.equal(fake.times.length,0);
  }
});

test('服务端没有确认关闭时不显示通过，面板提前退出不再建立连接',async t=>{
  const fake=await fakeSeed(t,{manual:true});
  const checked=checkSession(fake.options,signal());
  await until(()=>fake.input.length===1);
  const ws=fake.sessions[0].socket;
  ws.removeAllListeners('message');
  ws.on('message',()=>ws.terminate());
  fake.send('session.created');
  assert.equal((await checked).reason,'unconfirmed');
  const controller=new AbortController();
  controller.abort();
  assert.equal((await checkSession(fake.options,controller.signal)).reason,'user');
  await delay(20);
  assert.equal(fake.sessions.length,1);
});

test('创建或关闭回执带错误时不能判定连接自检成功',async t=>{
  for(const stage of ['created','closed']){
    for(const error of [{error:{message:marker}},{status_code:55000001}]){
      const fake=await fakeSeed(t,{manual:true});
      const checked=checkSession(fake.options,signal());
      await until(()=>fake.input.length===1);
      const ws=fake.sessions[0].socket;
      ws.removeAllListeners('message');
      ws.once('message',()=>fake.send('session.closed',stage==='closed'?error:{status_code:0}));
      fake.send('session.created',stage==='created'?error:{status_code:0});
      const result=await checked;
      assert.equal(result.reason,stage==='created'?'service':'unconfirmed');
      assert.equal(result.connectMs===null,stage==='created');
      assert.equal(fake.sessions.length,1);
    }
  }
});

test('手动取消等待中的验证，关闭会话且不重连',async t=>{
  const fake=await fakeSeed(t,{manual:true});
  const controller=new AbortController();
  const checked=checkSession(fake.options,controller.signal);
  await until(()=>fake.input.length===1);
  controller.abort();
  assert.equal((await checked).reason,'user');
  assert.equal(fake.events('session.close').length,1);
  assert.equal(fake.sessions.length,1);
});
