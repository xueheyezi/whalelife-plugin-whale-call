/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {EventEmitter,once} from 'node:events';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {fakeSeed,asr,tts,sample as replyAudio} from './fake-seed.mjs';
import {until} from './fake-media.mjs';
import {confirmCloud,checkSession} from '../scripts/manual-seed.mjs';
import {checkSample} from '../scripts/voice-sample.mjs';
import {Realtime} from '../src/realtime.ts';
import {bytes} from '../src/pcm.ts';
import {Microphone} from '../src/resample.ts';

const marker='private-service-marker';
const signal=()=>new AbortController().signal;

test('只验连接与正式通话的授权互不通用，停止和过期管道不准连接',async()=>{
  const probe={key:marker,probe:true,paid:true};
  const live={key:marker,peer:true,upload:true,paid:true};
  const sample={key:marker,sample:true,paid:true};
  const commit={key:marker,sampleCommit:true,paid:true};
  for (const [scope,body,allowed] of [
    ['probe',probe,true],['probe',live,false],['call',probe,false],
    ['probe',{...probe,paid:false},false],['probe',{...probe,upload:true},false],
    ['unknown',probe,false],
    ['sample',sample,true],['sample',probe,false],['sample',live,false],
    ['call',sample,false],['probe',sample,false],['sample',{...sample,paid:false},false],
    ['sample-commit',commit,true],['sample-commit',sample,false],['sample-commit',probe,false],
    ['sample-commit',live,false],['sample',commit,false],['call',commit,false],['probe',commit,false],
    ['hosted',commit,false],['sample-commit',{...commit,paid:false},false],
    ['sample-commit',{...commit,upload:true},false],['sample-commit',{...commit,sample:true},false],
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

// A synchronous in-memory socket; no provider or system speech is invoked.
function localSocket(handle){
  const wire=[],times=[];
  const socket=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,
    close(){this.readyState=3;this.emit('close')},terminate(){this.close()},
    send(raw){
      const event=JSON.parse(raw),at=performance.now();
      wire.push(event);times.push(at);
      if(event.type==='session.close')emit('session.closed');
      else handle?.(event,emit);
    }});
  const emit=(type,fields={})=>socket.emit('message',Buffer.from(JSON.stringify({type,...fields})),false);
  return {socket,wire,times,emit,model:{voice:'test',open:()=>socket}};
}

const frame=(value=0)=>{
  const pcm=Buffer.alloc(bytes);
  for(let i=0;i<bytes;i+=2)pcm.writeInt16LE(value,i);
  return pcm;
};
const silent=frame();
const output={write:()=>true,pending:()=>0,clear:()=>true};

test('explicit commit flushes unexpired queued frames in order, drops expired frames, and resets the send clock',t=>{
  let now=1000;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(globalThis,'setTimeout',()=>({unref(){}}));
  t.mock.method(globalThis,'clearTimeout',()=>{});
  const f=localSocket(),voice=new Realtime(f.model,output);
  assert.equal(voice.commitInput(),false);voice.start();
  f.socket.emit('open');assert.equal(voice.commitInput(),false);
  f.emit('session.created');
  const pcm=[frame(1000),frame(2000),frame(3000),frame(4000)],uploaded=[];
  for(const [i,at] of [1000,1001,1005,1006].entries()){
    now=at;voice.capture(pcm[i],undefined,at=>uploaded.push([i,at]));
  }
  now=1077;assert.equal(voice.commitInput(),true);
  assert.equal(voice.status().uploaded,3);assert.equal(voice.status().dropped,1);
  assert.deepEqual(uploaded,[[0,1000],[2,1077],[3,1077]]);
  const convert=new Microphone(),expected=[0,2,3].map(i=>convert.convert(pcm[i]).toString('base64'));
  assert.deepEqual(f.wire.map(e=>e.type),['session.create',...expected.map(()=> 'input_audio_buffer.append'),'input_audio_buffer.commit']);
  assert.deepEqual(f.wire.filter(e=>e.type==='input_audio_buffer.append').map(e=>e.audio),expected);
  // Even on this same tick, the previous send pacer cannot hold new input.
  voice.capture(silent);assert.equal(voice.status().uploaded,4);
  voice.stop();assert.equal(voice.commitInput(),false);
});

test('a failed append while flushing stops the session and never sends commit',t=>{
  let now=1000,fail=false;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(globalThis,'setTimeout',()=>({unref(){}}));
  t.mock.method(globalThis,'clearTimeout',()=>{});
  const f=localSocket(event=>{if(fail && event.type==='input_audio_buffer.append')throw Error(marker);});
  const voice=new Realtime(f.model,output);
  voice.start();f.socket.emit('open');f.emit('session.created');
  voice.capture(silent);now=1001;voice.capture(silent);
  fail=true;assert.equal(voice.commitInput(),false);
  assert.ok(!f.wire.some(e=>e.type==='input_audio_buffer.commit'));
  assert.equal(voice.status().uploaded,1);assert.equal(voice.status().issue,'network');
  assert.doesNotMatch(JSON.stringify(voice.status()),new RegExp(marker));
});

test('commit acknowledgment is safely ignored on success and stops on provider error with a fixed reason',()=>{
  for(const [error,reason] of [[{status_code:1},'service'],[{error:{message:'InvalidSpeaker '+marker}},'speaker']]){
    const f=localSocket(),voice=new Realtime(f.model,output);
    voice.start();f.socket.emit('open');f.emit('input_audio_buffer.committed');
    assert.equal(voice.status().phase,'connecting');f.emit('session.created');
    f.emit('input_audio_buffer.committed',{status_code:0,item_id:marker});
    assert.equal(voice.status().phase,'listening');assert.equal(voice.status().issue,undefined);
    f.emit('input_audio_buffer.committed',error);
    assert.equal(voice.status().phase,'failed');assert.equal(voice.status().issue,reason);
    assert.doesNotMatch(JSON.stringify(voice.status()),new RegExp(marker));
  }
});

function sampleSocket(onEvent){
  let f;
  f=localSocket((event,emit)=>{
    if(event.type==='session.create')emit('session.created');
    else onEvent(event,emit,f);
  });
  f.model.open=()=>{queueMicrotask(()=>f.socket.emit('open'));return f.socket;};
  return f;
}
function answer(emit,id){
  emit(tts+'started',{question_id:'q'+id,response_id:'r'+id});
  emit(tts+'delta',{response_id:'r'+id,delta:replyAudio(3000,960*6)});
  emit(tts+'done',{response_id:'r'+id});
}

test('sample comparison replaces trailing synth frames with exact silence, tracks first events and detects a second response',async()=>{
  const frames=[silent,frame(1200),silent,frame(1800),frame(1),frame(2),silent];
  let appended=0,asrAt,packetAt;
  const f=sampleSocket((event,emit)=>{
    if(event.type==='input_audio_buffer.append'){
      appended++;
      if(appended===5){
        asrAt=performance.now();emit(asr+'completed',{transcript:marker,item_id:marker});
        packetAt=performance.now();answer(emit,1); // server VAD can win the race
      }
      if(appended===30)answer(emit,2); // arrives well after the first five decoded frames
    }else if(event.type==='input_audio_buffer.commit'){
      emit('input_audio_buffer.committed',{item_id:marker});
      emit('input_audio_buffer.committed',{item_id:'second'});
    }
  });
  const result=await checkSample(f.model,signal(),{frames,commitAfterMs:240});
  assert.equal(result.reason,'decoded');assert.equal(result.speechFrames,4);
  assert.equal(result.commitSent,true);assert.equal(result.committed,true);assert.equal(result.responseCount,2);
  assert.ok(result.decoded>=5 && result.closed);
  const ci=f.wire.findIndex(e=>e.type==='input_audio_buffer.commit');
  assert.ok(ci>0);assert.equal(f.wire.filter(e=>e.type==='input_audio_buffer.commit').length,1);
  const before=f.wire.slice(0,ci).filter(e=>e.type==='input_audio_buffer.append');
  assert.equal(before.length,16);
  const mic=new Microphone();
  assert.deepEqual(before.map(e=>e.audio),[...frames.slice(0,4),...Array(12).fill(silent)]
    .map(pcm=>mic.convert(pcm).toString('base64')));
  const end=f.times[f.wire.findIndex((e,i)=>e.type==='input_audio_buffer.append' &&
    f.wire.slice(0,i+1).filter(p=>p.type==='input_audio_buffer.append').length===4)];
  const commit=f.times[ci];
  const within=(actual,expected)=>assert.ok(Number.isInteger(actual) && Math.abs(actual-expected)<20);
  within(result.speechEndToAsrMs,asrAt-end);within(result.speechEndToPacketMs,packetAt-end);
  within(result.commitToAsrMs,asrAt-commit);within(result.commitToPacketMs,packetAt-commit);
  assert.ok(result.commitToAsrMs<0 && result.commitToPacketMs<0);
  assert.ok(Number.isInteger(result.commitToCommittedMs) && result.commitToCommittedMs>=0);
  assert.ok(f.times.at(-1)-end>=1400);
  assert.ok(result.shapes.includes('input_audio_buffer.committed'));
  assert.doesNotMatch(JSON.stringify(result),new RegExp(marker));
});

test('ordinary sample uses the same timing but never commits; commit mode rejects invalid waits before opening',async()=>{
  for(const commitAfterMs of [-1,2001,1.5,null,NaN,'240',true]){
    await assert.rejects(checkSample({open(){throw Error('must not open');}},signal(),{frames:[silent],commitAfterMs}),
      /时长无效/);
  }
  let appended=0;
  const f=sampleSocket((event,emit)=>{
    if(event.type==='input_audio_buffer.append' && ++appended===3){
      emit(asr+'completed',{item_id:marker});answer(emit,1);
    }
  });
  const result=await checkSample(f.model,signal(),{frames:[frame(1200),frame(1300),silent]});
  assert.equal(result.reason,'decoded');assert.equal(result.speechFrames,2);
  assert.equal(result.responseCount,1);assert.ok(result.speechEndToAsrMs>=0);
  assert.equal(result.commitSent,false);assert.equal(result.committed,false);
  assert.equal(result.commitToCommittedMs,null);assert.equal(result.commitToAsrMs,null);assert.equal(result.commitToPacketMs,null);
  assert.ok(!f.wire.some(e=>e.type==='input_audio_buffer.commit'));
});

test('all-silent fixtures use the last frame, zero delay commits after it, and failed acknowledgments expose only event category',async()=>{
  const f=sampleSocket((event,emit)=>{
    if(event.type==='input_audio_buffer.commit')emit('input_audio_buffer.committed',{error:{message:marker}});
  });
  const result=await checkSample(f.model,signal(),{frames:[silent,silent],commitAfterMs:0});
  assert.equal(result.reason,'service');assert.equal(result.speechFrames,2);assert.equal(result.uploaded,2);
  assert.equal(result.commitSent,true);assert.equal(result.committed,false);assert.equal(result.commitToCommittedMs,null);
  assert.equal(result.speechEndToAsrMs,null);assert.equal(result.speechEndToPacketMs,null);
  assert.equal(result.responseCount,0);
  assert.ok(result.shapes.includes('input_audio_buffer.committed err'));
  assert.doesNotMatch(JSON.stringify(result),new RegExp(marker));
});
