/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {fakeSeed,asr,tts} from './fake-seed.mjs';
import {DirectSession} from '../src/direct-session.ts';
import {createDirectServer,validatePublicOrigin} from '../src/direct-server.ts';
import {confirmDirect,runDirect} from '../scripts/direct-voice.mjs';

const marker='fixture-private-marker';
const until=async fn=>{
  const end=Date.now()+3000;
  while(!fn()){if(Date.now()>end)throw Error('fixture deadline');await delay(5);}
};
const secretFree=(value,secrets)=>assert.ok(secrets.every(s=>!JSON.stringify(value).includes(s)));
const pcm=value=>{const p=Buffer.alloc(2);p.writeInt16LE(value);return p;};
const audio=data=>({delta:data.toString('base64')});

async function sessionFixture(t,options={}){
  const seed=await fakeSeed(t),events=[],frames=[];
  let socket;
  const voice=new DirectSession({model:{...seed.options,open:()=>socket=seed.options.open()},
    instructions:marker,onEvent:e=>events.push(e),onAudio:(id,data)=>frames.push({id,data}),...options});
  assert.equal(voice.sendAudio(pcm(1)),false);assert.equal(voice.commitInput(),false);
  voice.start();assert.equal(voice.sendAudio(pcm(1)),false);assert.equal(voice.commitInput(),false);
  await until(()=>voice.status().phase==='listening');
  return {...seed,voice,events,frames,socket,stop:async()=>{voice.stop();return await voice.whenClosed();}};
}

test('direct session validates PCM16k and drops backpressure without closing or retransmitting',async t=>{
  const f=await sessionFixture(t);
  assert.equal(f.events[0].kind,'ready');
  assert.ok(Number.isInteger(f.voice.metrics().connectMs));
  for(const invalid of [Buffer.alloc(0),Buffer.alloc(1),Buffer.alloc(3),Buffer.alloc(6402),'raw',null])
    assert.equal(f.voice.sendAudio(invalid),false);
  const input=Buffer.alloc(6400,7);
  assert.equal(f.voice.sendAudio(pcm(1)),true);assert.equal(f.voice.sendAudio(input),true);
  Object.defineProperty(f.socket,'bufferedAmount',{configurable:true,get:()=>16385});
  assert.equal(f.voice.sendAudio(pcm(2)),false);assert.equal(f.voice.status().active,true);
  delete f.socket.bufferedAmount;
  await until(()=>f.events.filter(e=>e.kind==='ready').length===1&&f.input.length>=3);
  const sent=f.input.filter(e=>e.type==='input_audio_buffer.append');
  assert.equal(sent.length,2);assert.ok(Buffer.from(sent[1].audio,'base64').equals(input));
  assert.equal(f.voice.metrics().uploadedFrames,2);assert.equal(f.voice.metrics().droppedFrames,1);
  assert.equal(f.input[0].session.audio.input.format.rate,16000);
  assert.equal(f.input[0].session.audio.output.format.rate,24000);
  assert.ok(f.input[0].session.instructions.includes(marker));
  secretFree(f.voice.status(),[marker,f.key]);
  assert.equal(await f.stop(),true);assert.equal(f.voice.stop(),false);assert.equal(f.voice.start(),false);
});

test('commit throttle, first ASR/audio timing, acknowledgments and fixed-category provider error',async t=>{
  const f=await sessionFixture(t);
  let now=1000;t.mock.method(performance,'now',()=>now);
  assert.equal(f.voice.commitInput(),true);now=1199;assert.equal(f.voice.commitInput(),false);
  now=1200;assert.equal(f.voice.commitInput(),true);
  await until(()=>f.input.filter(e=>e.type==='input_audio_buffer.commit').length===2);
  now=1230;f.send('input_audio_buffer.committed',{item_id:marker});
  await until(()=>f.voice.metrics().committedCount===1);
  assert.equal(f.voice.metrics().lastCommitAckMs,230);
  now=1240;f.send('input_audio_buffer.committed',{status_code:0});
  await until(()=>f.voice.metrics().committedCount===2);
  assert.equal(f.voice.metrics().lastCommitAckMs,40);
  now=1280;f.send(asr+'started',{item_id:'item'});f.send(asr+'completed',{item_id:'item',transcript:marker});
  await until(()=>f.events.some(e=>e.kind==='asr_done'));
  now=1330;f.output('started',1);f.send(tts+'delta',audio(pcm(1)));
  await until(()=>f.frames.length===1);
  assert.equal(f.voice.metrics().lastCommitToAsrMs,80);
  assert.equal(f.voice.metrics().lastCommitToPacketMs,130);
  assert.equal(f.voice.metrics().lastAsrToPacketMs,50);
  assert.equal(f.voice.metrics().commitSentCount,2);
  f.send('input_audio_buffer.committed',{error:{message:'InvalidSpeaker '+marker}});
  await until(()=>!f.voice.status().active);
  assert.equal(f.voice.status().issue,'speaker');assert.equal(await f.voice.whenClosed(),true);
  secretFree([f.voice.status(),f.events],[marker,f.key]);
});

test('24kHz leading silence trim is capped at 200ms and preserves the first weak and subsequent samples',async t=>{
  const f=await sessionFixture(t);
  f.output('started',1);f.send(tts+'delta',audio(Buffer.alloc(9598)));
  f.send(tts+'delta',audio(Buffer.concat([pcm(0),pcm(1),pcm(0),pcm(-1)])));
  f.send(tts+'delta',audio(pcm(0)));f.output('done',1);
  await until(()=>f.frames.length===2 && f.voice.status().phase==='listening');
  assert.ok(f.frames[0].data.equals(Buffer.concat([pcm(1),pcm(0),pcm(-1)])));
  assert.ok(f.frames[1].data.equals(pcm(0)));assert.equal(f.frames[0].id,f.frames[1].id);
  f.output('started',2);f.output('delta',2,audio(Buffer.alloc(9604)));
  await until(()=>f.frames.length===3);
  assert.equal(f.frames[2].data.length,4);assert.ok(f.frames[2].id>f.frames[0].id);
  assert.equal(f.voice.metrics().receivedChunks,4);
  assert.equal(await f.stop(),true);
});

test('interrupt atomically clears generation, correlates cancellation and rejects retired or ambiguous anonymous audio',async t=>{
  const f=await sessionFixture(t);
  f.output('started',1);f.send(tts+'delta',audio(pcm(1)));await until(()=>f.frames.length===1);
  const old=f.frames[0].id;
  assert.equal(f.voice.interrupt('barge_in'),true);
  const clear=f.events.at(-1);assert.equal(clear.kind,'clear');assert.equal(clear.source,'barge_in');assert.ok(clear.turnId>old);
  assert.equal(f.voice.status().phase,'interrupting');assert.equal(f.voice.interrupt('manual'),false);
  f.output('delta',1,audio(pcm(2)));f.output('started',2);f.send(tts+'delta',audio(pcm(3)));
  f.send('response.canceled',{response_id:'unrelated'});
  await delay(25);assert.equal(f.voice.status().phase,'interrupting');assert.equal(f.frames.length,1);
  f.send('response.canceled',{response_id:'r1',event_id:'cancel-1'});
  await until(()=>f.voice.status().phase==='listening');
  f.output('started',2);f.output('started',1);f.send(tts+'delta',audio(pcm(4)));
  f.output('delta',2,audio(pcm(5)));f.send(tts+'delta',audio(pcm(6)));
  await until(()=>f.frames.length===3);
  assert.ok(f.frames[1].id>old);assert.equal(f.frames[1].id,f.frames[2].id);
  assert.ok(f.frames[1].data.equals(pcm(5))&&f.frames[2].data.equals(pcm(6)));
  f.send('response.canceled',{response_id:'r1',event_id:'cancel-1'});
  f.send('response.canceled',{response_id:'r2',event_id:'server-2'});
  await until(()=>f.voice.metrics().interruptions===2);
  assert.equal(f.voice.status().phase,'listening');
  assert.equal(f.input.filter(e=>e.type==='response.cancel').length,1);
  assert.equal(await f.stop(),true);
});

test('invalid output audio stops without exposing raw content',async t=>{
  const f=await sessionFixture(t);f.output('started',1);
  f.output('delta',1,audio(Buffer.alloc(3)));
  await until(()=>!f.voice.status().active);
  assert.equal(f.voice.status().issue,'protocol');assert.equal(f.frames.length,0);
  assert.equal(await f.voice.whenClosed(),true);
  secretFree(f.events,[marker,f.key]);
});

const userText='测试今天的天气',answerText='我们聊聊晴天吧';
function utterance(f,n,patch={}){
  if(!patch.noStart)f.send(asr+'started',{item_id:'i'+n,...patch.start});
  f.send(asr+'completed',{item_id:'i'+n,transcript:userText,...patch.completed});
}
function textDone(f,n,extra={}){
  f.send('response.output_text.done',{question_id:'q'+n,response_id:'r'+n,text:answerText,...extra});
}
async function audioDone(f,n,extra={},data=pcm(1)){
  const previous=f.voice.status().turnId;
  f.output('started',n);f.output('delta',n,audio(data));f.output('done',n,extra);
  await until(()=>f.voice.status().turnId>previous&&f.voice.status().phase==='listening');
  return f.voice.status().turnId;
}
test('direct memory waits for exact ASR/text/audio and positive browser receipt, then saves that turn once',async t=>{
  const saved=[],f=await sessionFixture(t,{remember:pair=>saved.push(pair)});
  utterance(f,1);textDone(f,1);
  const first=await audioDone(f,1);
  assert.equal(saved.length,0);f.voice.markPlayed(first+1);assert.equal(saved.length,0);
  f.voice.markPlayed(first);assert.equal(saved.length,1);
  assert.ok(saved[0].user===userText&&saved[0].assistant===answerText);
  f.voice.markPlayed(first);textDone(f,1);assert.equal(saved.length,1);
  utterance(f,2);const second=await audioDone(f,2);
  f.voice.markPlayed(second);assert.equal(saved.length,1);
  textDone(f,2);await until(()=>saved.length===2);f.voice.markPlayed(second);assert.equal(saved.length,2);
  secretFree([f.events,f.voice.status()],[userText,answerText,f.key]);
  assert.equal(await f.stop(),true);
});

test('direct memory rejects unpaired or duplicate ASR, sensitive or mismatched output, failed or silent audio and stale receipts',async t=>{
  const saved=[],f=await sessionFixture(t,{remember:pair=>saved.push(pair)});
  const cases=[
    {asr:{noStart:true}},
    {asr:{completed:{item_id:'different'}}},
    {asr:{completed:{transcript:'密码 test'}}},
    {duplicateAsr:true},
    {duplicateStart:true},
    {text:{text:'（低声）'+answerText}},
    {text:{response_id:'other'}},
    {text:{question_id:''}},
    {text:{error:{message:marker}}},
    {duplicateText:true},
    {done:{status_code:1}},
    {data:Buffer.alloc(9602)},
  ];
  for(const [index,entry] of cases.entries()){
    const n=index+1;utterance(f,n,entry.asr);
    if(entry.duplicateAsr)f.send(asr+'completed',{item_id:'i'+n,transcript:userText});
    if(entry.duplicateStart)f.send(asr+'started',{item_id:'i'+n});
    textDone(f,n,entry.text);if(entry.duplicateText)textDone(f,n);
    const turn=await audioDone(f,n,entry.done,entry.data);
    f.voice.markPlayed(turn);assert.equal(saved.length,0);
  }
  const n=cases.length+1;utterance(f,n);textDone(f,n);
  f.output('started',n);f.output('delta',n,audio(pcm(1)));
  await until(()=>f.voice.status().phase==='responding');
  const early=f.voice.status().turnId;f.voice.markPlayed(early);
  f.output('done',n);await until(()=>f.voice.status().phase==='listening');
  f.voice.markPlayed(early);assert.equal(saved.length,0);
  const duplicate=n+1;utterance(f,duplicate);textDone(f,duplicate);
  f.output('started',duplicate);f.output('started',duplicate);
  f.output('delta',duplicate,audio(pcm(1)));f.output('done',duplicate);
  await until(()=>f.voice.status().turnId>early&&f.voice.status().phase==='listening');
  f.voice.markPlayed(f.voice.status().turnId);assert.equal(saved.length,0);
  assert.equal(await f.stop(),true);
});

test('interrupt, ASR failure, cancel after done, new generation and stop revoke the pending memory draft immediately',async t=>{
  const saved=[],f=await sessionFixture(t,{remember:pair=>saved.push(pair)});
  utterance(f,1);textDone(f,1);let turn=await audioDone(f,1);
  f.voice.interrupt('manual');f.voice.markPlayed(turn);assert.equal(saved.length,0);
  utterance(f,2);textDone(f,2);turn=await audioDone(f,2);
  f.send(asr+'failed',{item_id:'i2'});
  await delay(20);f.voice.markPlayed(turn);assert.equal(saved.length,0);
  utterance(f,3);textDone(f,3);turn=await audioDone(f,3);
  f.send('response.canceled',{question_id:'q3',response_id:'r3'});
  await delay(20);f.voice.markPlayed(turn);assert.equal(saved.length,0);
  utterance(f,4);textDone(f,4);turn=await audioDone(f,4);
  // A fresh utterance invalidates any unconfirmed previous reply.
  utterance(f,5);textDone(f,5);const next=await audioDone(f,5);
  f.voice.markPlayed(turn);assert.equal(saved.length,0);
  assert.equal(await f.stop(),true);f.voice.markPlayed(next);assert.equal(saved.length,0);
});

test('a memory-enabled session cannot confirm speech that its audio sink did not send',async t=>{
  const saved=[],f=await sessionFixture(t,{remember:pair=>saved.push(pair),onAudio:()=>false});
  utterance(f,1);textDone(f,1);const turn=await audioDone(f,1);
  f.voice.markPlayed(turn);assert.equal(saved.length,0);assert.equal(await f.stop(),true);
});

test('connecting and unacknowledged interruption use the specified bounded timeouts without reconnecting',async t=>{
  const native=setTimeout;
  let connectDeadline,cancelDeadline;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if(ms===8500){connectDeadline=fn;return native(fn,60000,...args);}
    if(ms===2500){cancelDeadline=fn;return native(fn,60000,...args);}
    return native(fn,ms,...args);
  });
  const manual=await fakeSeed(t,{manual:true});
  const connecting=new DirectSession({model:manual.options});
  connecting.start();await until(()=>manual.input.length===1);
  assert.equal(typeof connectDeadline,'function');connectDeadline();
  assert.equal(connecting.status().issue,'timeout');assert.equal(await connecting.whenClosed(),true);
  assert.equal(connecting.start(),false);assert.equal(manual.sessions.length,1);
  const f=await sessionFixture(t);
  f.output('started',1);await until(()=>f.voice.status().phase==='responding');
  assert.equal(f.voice.interrupt('manual'),true);
  assert.equal(typeof cancelDeadline,'function');cancelDeadline();
  assert.equal(f.voice.status().issue,'timeout');assert.equal(await f.voice.whenClosed(),true);
  assert.equal(f.voice.start(),false);assert.equal(f.sessions.length,1);
});

async function serverFixture(t,options={}){
  const seed=await fakeSeed(t);
  const server=createDirectServer({model:seed.options,instructions:marker,personaName:'测试鱼',
    port:0,staticDir:'unused',readAsset:async name=>'fixture '+name,...options});
  const info=await server.start();
  t.after(()=>server.close());
  return {seed,server,info,origin:'http://127.0.0.1:'+info.port,ws:'ws://127.0.0.1:'+info.port+'/ws'};
}
async function client(f,origin=f.origin,host){
  const ws=new WebSocket(f.ws,{origin,headers:host?{Host:host}:undefined}),messages=[],frames=[];
  ws.on('message',(raw,binary)=>{if(binary)frames.push(Buffer.from(raw));else messages.push(JSON.parse(raw.toString()));});
  ws.on('error',()=>{});
  await once(ws,'open');
  return {ws,messages,frames,send:data=>ws.send(JSON.stringify(data)),
    wait:async fn=>{await until(()=>messages.some(fn));return messages.find(fn);},
    auth(token=f.info.token){ws.send(JSON.stringify({type:'auth',token}));}};
}
function http(f,path,method='GET',host){
  return new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:f.info.port,path,method,headers:host?{Host:host}:{}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
    });req.on('error',reject);req.end();
  });
}
function rejectedUpgrade(f,origin,url=f.ws,host){
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket(url,{origin,headers:host?{Host:host}:undefined});
    ws.on('error',()=>{});
    ws.once('unexpected-response',(_req,res)=>{const code=res.statusCode;res.resume();ws.terminate();resolve(code);});
    ws.once('open',()=>{ws.terminate();reject(Error('unexpected upgrade'));});
  });
}

test('HTTP exposes only exact static paths and loopback host; WS checks origin, port and path',async t=>{
  const f=await serverFixture(t,{allowedOrigins:['https://fixture.invalid']});
  const home=await http(f,'/');
  assert.equal(home.status,200);assert.equal(home.body.toString(),'fixture index.html');
  assert.equal(home.headers['cache-control'],'no-store');assert.equal(home.headers['referrer-policy'],'no-referrer');
  assert.equal(home.headers['x-content-type-options'],'nosniff');assert.ok(home.headers['content-security-policy'].includes("frame-ancestors 'none'"));
  for(const path of ['/app.js','/worklet.js','/styles.css'])assert.equal((await http(f,path)).status,200);
  assert.equal((await http(f,'/','HEAD')).body.length,0);
  for(const path of ['/index.html','/../app.js','/%2e%2e/app.js','/app.js?x=1','/config/test','/__proto__'])
    assert.equal((await http(f,path)).status,404);
  assert.equal((await http(f,'/','POST')).status,405);
  assert.equal((await http(f,'/','GET','fixture.invalid:'+f.info.port)).status,403);
  for(const origin of ['http://fixture.invalid:'+f.info.port,'http://127.0.0.1:1','null','https://127.0.0.1:'+f.info.port])
    assert.equal(await rejectedUpgrade(f,origin),403);
  assert.equal(await rejectedUpgrade(f,undefined),403);
  assert.equal(await rejectedUpgrade(f,f.origin,f.ws+'?x=1'),403);
  const allowed=await client(f,'https://fixture.invalid');allowed.auth();
  assert.equal((await allowed.wait(m=>m.type==='ready')).type,'ready');
  allowed.ws.close();await until(()=>!f.server.status().connected);
  assert.equal(f.seed.sessions.length,0);
  assert.throws(()=>createDirectServer({model:f.seed.options,personaName:'test',staticDir:'unused',host:'0.0.0.0'}));
  for(const value of [9,601,10.5])assert.throws(()=>createDirectServer({model:f.seed.options,personaName:'test',staticDir:'unused',maxSeconds:value}));
});

test('public HTTPS origin is opt-in, canonical and loopback-only; mock Host/Origin and WSS CSP remain exact',async t=>{
  const origin='https://voice.fixture.invalid:8443',host='voice.fixture.invalid:8443';
  for(const bad of [null,1,'','http://voice.fixture.invalid','https://voice.fixture.invalid/',
    'https://voice.fixture.invalid/path','https://voice.fixture.invalid?x=1','https://voice.fixture.invalid#token=x',
    'https://name:password@voice.fixture.invalid','https://VOICE.fixture.invalid','https://voice.fixture.invalid:443',
    'https://[2001:db8::zz]','https://[2001:0db8::1]','https://*.fixture.invalid','https://fixture.invalid;evil',
    ' https://voice.fixture.invalid'])assert.throws(()=>validatePublicOrigin(bad),/invalid public origin/);
  assert.equal(validatePublicOrigin(origin),origin);
  assert.equal(validatePublicOrigin('https://[2001:db8::1]:8443'),'https://[2001:db8::1]:8443');
  const ordinary=await serverFixture(t);
  assert.equal(Object.hasOwn(ordinary.info,'publicUrl'),false);
  assert.equal((await http(ordinary,'/','GET',host)).status,403);
  assert.equal(await rejectedUpgrade(ordinary,origin,ordinary.ws,host),403);
  const f=await serverFixture(t,{publicOrigin:origin});
  assert.equal(f.info.publicUrl,origin+'/');assert.ok(f.info.url.startsWith('http://127.0.0.1:'));
  assert.throws(()=>createDirectServer({model:f.seed.options,personaName:'test',staticDir:'unused',
    host:'localhost',publicOrigin:origin}),/loopback/);
  const page=await http(f,'/','GET',host);
  assert.equal(page.status,200);
  assert.ok(page.headers['content-security-policy'].includes('wss://'+host));
  assert.ok(page.headers['content-security-policy'].includes("manifest-src 'self'"));
  assert.equal(page.headers['cache-control'],'no-store');
  const manifest=await http(f,'/manifest.webmanifest','GET',host),icon=await http(f,'/icon.svg','GET',host);
  assert.equal(manifest.status,200);assert.equal(manifest.headers['content-type'],'application/manifest+json;charset=utf-8');
  assert.equal(icon.status,200);assert.equal(icon.headers['content-type'],'image/svg+xml;charset=utf-8');
  for(const path of ['/manifest.webmanifest?x=1','/../icon.svg','/%2e%2e/icon.svg'])assert.equal((await http(f,path,'GET',host)).status,404);
  assert.equal((await http(f,'/','GET','voice.fixture.invalid.evil:8443')).status,403);
  for(const wrong of ['http://'+host,'https://voice.fixture.invalid','https://voice.fixture.invalid.evil:8443','null'])
    assert.equal(await rejectedUpgrade(f,wrong,f.ws,host),403);
  assert.equal(await rejectedUpgrade(f,origin,f.ws,'voice.fixture.invalid.evil:8443'),403);
  // URL stays ws://127.0.0.1; the proxy headers are synthetic. No DNS,
  // certificate/TLS setup, reverse-proxy deployment or external request.
  const c=await client(f,origin,host);c.auth();await c.wait(m=>m.type==='ready');
  assert.equal(f.seed.sessions.length,0);secretFree(c.messages,[f.info.token,f.seed.key,marker]);
  c.ws.close();await until(()=>!f.server.status().connected);
});

test('auth is first, token comparison is exact, and one authenticated client owns the lock',async t=>{
  const f=await serverFixture(t);
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(f.info.token));
  const bad=await client(f);bad.auth('wrong');
  assert.equal((await bad.wait(m=>m.type==='error')).reason,'auth');
  const badCommand=await client(f);badCommand.send({type:'start'});
  assert.equal((await badCommand.wait(m=>m.type==='error')).reason,'auth');
  const owner=await client(f,'http://localhost:'+f.info.port);owner.auth();
  const ready=await owner.wait(m=>m.type==='ready');
  assert.equal(ready.personaName,'测试鱼');assert.equal(ready.maxSeconds,120);assert.equal(ready.eotMode,'server');
  secretFree(ready,[f.info.token,f.seed.key,marker]);
  const other=await client(f);other.auth();assert.equal((await other.wait(m=>m.type==='error')).reason,'busy');
  owner.send({type:'ping'});await owner.wait(m=>m.type==='pong');assert.equal(f.seed.sessions.length,0);
  owner.ws.close();await until(()=>!f.server.status().connected);
  const next=await client(f);next.auth();await next.wait(m=>m.type==='ready');next.ws.close();
});

test('authenticated start only creates one provider session, frames 24kHz audio with LE turnID, configures barge-in and closes safely',async t=>{
  const f=await serverFixture(t),c=await client(f);c.auth();await c.wait(m=>m.type==='ready');
  c.send({type:'start',eotMode:'client',bargeIn:false});await c.wait(m=>m.type==='event'&&m.kind==='ready');
  c.send({type:'start'});assert.equal((await c.wait(m=>m.type==='error')).reason,'busy');
  c.ws.send(pcm(7));await until(()=>f.seed.input.some(e=>e.type==='input_audio_buffer.append'));
  assert.equal(f.seed.sessions.length,1);
  c.send({type:'commit'});await until(()=>f.seed.input.some(e=>e.type==='input_audio_buffer.commit'));
  f.seed.send('input_audio_buffer.committed');await c.wait(m=>m.kind==='committed');
  f.seed.output('started',1);f.seed.output('delta',1,audio(Buffer.concat([pcm(0),pcm(1),pcm(2)])));
  const speak=await c.wait(m=>m.kind==='speaking');await until(()=>c.frames.length===1);
  assert.equal(c.frames[0].readUInt32LE(0),speak.turnId);
  assert.ok(c.frames[0].subarray(4).equals(Buffer.concat([pcm(1),pcm(2)])));
  c.send({type:'interrupt',source:'barge_in'});c.send({type:'ping'});await c.wait(m=>m.type==='pong');
  assert.ok(!f.seed.input.some(e=>e.type==='response.cancel'));
  c.send({type:'config',bargeIn:true,eotMode:'client'});await c.wait(m=>m.type==='config'&&m.bargeIn===true);
  c.send({type:'interrupt',source:'barge_in'});const clear=await c.wait(m=>m.kind==='clear');
  assert.ok(clear.turnId>speak.turnId);
  await until(()=>f.seed.input.some(e=>e.type==='response.cancel'));
  f.seed.send('response.canceled',{response_id:'r1'});
  c.send({type:'stop'});const ended=await c.wait(m=>m.type==='ended');
  assert.equal(ended.reason,'user');assert.equal(ended.closed,true);assert.equal(ended.metrics.interruptions,1);
  assert.equal(ended.metrics.uploadedFrames,1);assert.equal(ended.metrics.commitSentCount,1);
  secretFree([c.messages,f.server.status()],[f.info.token,f.seed.key,marker]);await until(()=>!f.server.status().connected);
});

test('disconnect awaits provider close and frees lock; malformed authenticated messages never forward arbitrary data',async t=>{
  const f=await serverFixture(t),c=await client(f);
  c.auth();await c.wait(m=>m.type==='ready');c.send({type:'start'});
  await c.wait(m=>m.kind==='ready');c.ws.close();
  await until(()=>f.seed.input.some(e=>e.type==='session.close')&&!f.server.status().connected);
  const next=await client(f);next.auth();await next.wait(m=>m.type==='ready');
  next.send({type:'start',key:marker});assert.equal((await next.wait(m=>m.type==='error')).reason,'protocol');
  assert.equal(f.seed.sessions.length,1);secretFree(next.messages,[marker]);
});

test('server close keeps the provider session lock until close acknowledgment and sends final metrics',async t=>{
  const seed=await fakeSeed(t,{manual:true});
  const server=createDirectServer({model:seed.options,personaName:'测试鱼',staticDir:'unused',port:0});
  const info=await server.start();
  t.after(()=>server.close());
  const c=await client({info,origin:'http://127.0.0.1:'+info.port,ws:'ws://127.0.0.1:'+info.port+'/ws'});
  c.auth();await c.wait(m=>m.type==='ready');c.send({type:'start'});
  await until(()=>seed.input.length===1);seed.send('session.created');await c.wait(m=>m.kind==='ready');
  let requested=false,finished=false;
  const remote=seed.sessions[0].socket;
  remote.removeAllListeners('message');
  remote.on('message',raw=>{if(JSON.parse(raw.toString()).type==='session.close')requested=true;});
  const closing=server.close().then(()=>{finished=true;});
  await until(()=>requested);assert.equal(finished,false);assert.equal(server.status().connected,true);
  seed.send('session.closed');
  const ended=await c.wait(m=>m.type==='ended');await closing;
  assert.equal(ended.reason,'closed');assert.equal(ended.closed,true);assert.equal(finished,true);
  assert.equal(server.status().connected,false);
});

test('auth timeout, idle and configured maxSeconds close through the local provider only',async t=>{
  const native=setTimeout;
  let authTimer,idleTimer,limitTimer;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if(ms===3000){authTimer=fn;return native(fn,60000,...args);}
    if(ms===777){idleTimer=fn;return native(fn,60000,...args);}
    if(ms===10000){limitTimer=fn;return native(fn,60000,...args);}
    return native(fn,ms,...args);
  });
  const f=await serverFixture(t,{maxSeconds:10,idleMs:777});
  const unauthed=await client(f);assert.equal(typeof authTimer,'function');authTimer();
  assert.equal((await unauthed.wait(m=>m.type==='error')).reason,'auth');
  const idle=await client(f);idle.auth();await idle.wait(m=>m.type==='ready');idle.send({type:'start'});
  await idle.wait(m=>m.kind==='ready');assert.equal(typeof idleTimer,'function');idleTimer();
  const endedIdle=await idle.wait(m=>m.type==='ended');assert.equal(endedIdle.reason,'idle');assert.equal(endedIdle.closed,true);
  await until(()=>!f.server.status().connected);
  const limited=await client(f);limited.auth();await limited.wait(m=>m.type==='ready');limited.send({type:'start'});
  await limited.wait(m=>m.kind==='ready');assert.equal(typeof limitTimer,'function');limitTimer();
  const ended=await limited.wait(m=>m.type==='ended');assert.equal(ended.reason,'limit');assert.equal(ended.closed,true);
});

test('keepBackgroundCall is advertised in ready, toggles default idle timeout 15s/45s, and rejects non-booleans',async t=>{
  const native=setTimeout;
  const idleDelays=[];
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if(ms===15000||ms===45000){idleDelays.push(ms);return native(fn,60000,...args);}
    return native(fn,ms,...args);
  });
  const f=await serverFixture(t,{keepBackgroundCall:true});
  const c=await client(f);c.auth();
  const ready=await c.wait(m=>m.type==='ready');
  assert.equal(ready.keepBackgroundCall,true);assert.equal(ready.bargeIn,true);
  assert.equal(idleDelays.at(-1),45000);
  c.send({type:'config',eotMode:'client',bargeIn:false,keepBackgroundCall:false});
  const cfg=await c.wait(m=>m.type==='config');
  assert.deepEqual(cfg,{type:'config',eotMode:'client',bargeIn:false,keepBackgroundCall:false});
  assert.equal(idleDelays.at(-1),15000);
  c.send({type:'start',keepBackgroundCall:true});
  await c.wait(m=>m.kind==='ready');
  assert.equal(idleDelays.at(-1),45000);
  c.send({type:'config',keepBackgroundCall:'yes'});
  assert.equal((await c.wait(m=>m.type==='error')).reason,'protocol');
  await until(()=>!f.server.status().connected);
});

test('single-frame direct consent is isolated from other modes and revoked by any subsequent bytes',async()=>{
  const valid={direct:true,paid:true,key:marker};
  for(const [body,accepted] of [[valid,true],[{...valid,maxSeconds:10,port:0},true],
    [{...valid,publicOrigin:'https://voice.fixture.invalid:8443'},true],
    [{...valid,publicOrigin:'http://voice.fixture.invalid'},false],
    [{...valid,publicOrigin:'https://voice.fixture.invalid/'},false],[{...valid,publicOrigin:null},false],
    [{sample:true,paid:true,key:marker},false],[{sampleCommit:true,paid:true,key:marker},false],
    [{peer:true,upload:true,paid:true,key:marker},false],[{scope:'hosted-call',paid:true,key:marker},false],
    [{...valid,paid:false},false],[{...valid,extra:true},false],
    [{...valid,maxSeconds:9},false],[{...valid,maxSeconds:601},false],[{...valid,port:65536},false]]){
    const pipe=new PassThrough(),ctl=new AbortController(),pending=confirmDirect(pipe,ctl,500);
    const raw=JSON.stringify(body)+'\n';pipe.write(raw.slice(0,3));pipe.write(raw.slice(3));
    if(accepted){
      const grant=await pending;assert.ok(grant.key===marker);
      assert.equal(grant.maxSeconds,body.maxSeconds??120);assert.equal(grant.port,body.port??6130);
      assert.equal(grant.publicOrigin,body.publicOrigin);
      pipe.write('x');assert.equal(ctl.signal.aborted,true);
    }else await assert.rejects(pending);
    pipe.destroy();
  }
});

test('direct CLI path uses injected preset only after consent and reports only ephemeral pairing; stdin stop closes the local server',async t=>{
  const seed=await fakeSeed(t);
  const pipe=new PassThrough(),ctl=new AbortController(),reports=[];
  let reads=0,server;
  const running=runDirect(pipe,ctl,data=>reports.push(data),{
    readPreset:async()=>{reads++;return {};},
    oneCall:(_preset,key)=>{assert.ok(key===marker);return {model:seed.options,prepared:{instructions:marker}};},
    createServer:opts=>server=createDirectServer({...opts,readAsset:async()=>''})
  });
  assert.equal(reads,0);pipe.write(JSON.stringify({direct:true,paid:true,key:marker,maxSeconds:10,port:0})+'\n');
  await until(()=>reports.some(r=>r.phase==='ready'));
  const ready=reports.find(r=>r.phase==='ready');assert.ok(/^[A-Za-z0-9_-]{43}$/.test(ready.token));
  assert.ok(ready.url==='http://127.0.0.1:'+ready.port+'/');assert.equal(reads,1);
  secretFree([server.status(),reports],[marker,seed.key]);
  assert.equal(seed.sessions.length,0);
  pipe.write('stop');await running;
  assert.deepEqual(reports.at(-1),{phase:'finished',reason:'user',closed:true});
  secretFree(reports.at(-1),[marker,seed.key,ready.token]);pipe.destroy();
});

test('explicit publicOrigin consent advertises only the approved HTTPS URL and still opens no provider or tunnel',async t=>{
  const seed=await fakeSeed(t),pipe=new PassThrough(),ctl=new AbortController(),reports=[];
  const origin='https://voice.fixture.invalid:8443';let server;
  const running=runDirect(pipe,ctl,data=>reports.push(data),{
    readPreset:async()=>({}),
    oneCall:(_preset,key)=>{assert.ok(key===marker);return {model:seed.options,prepared:{instructions:marker}};},
    createServer:opts=>{
      assert.equal(opts.publicOrigin,origin);
      return server=createDirectServer({...opts,readAsset:async()=>''});
    }
  });
  pipe.write(JSON.stringify({direct:true,paid:true,key:marker,port:0,publicOrigin:origin})+'\n');
  await until(()=>reports.some(r=>r.phase==='ready'));
  const ready=reports.find(r=>r.phase==='ready');
  assert.equal(ready.publicUrl,origin+'/');assert.ok(ready.url.startsWith('http://127.0.0.1:'));
  secretFree([server.status(),reports],[marker,seed.key]);assert.equal(seed.sessions.length,0);
  pipe.write('stop');await running;assert.equal(reports.at(-1).closed,true);pipe.destroy();
});

test('function calling: flat tools, 1 aggregated frame per batch, streaming audio and bounded generic events',async t=>{
  const {buildSeedTools}=await import('../src/direct-tools.ts');
  const tools=buildSeedTools(['mock_paint']);let release,seen;const promise=new Promise(r=>release=r);
  const f=await sessionFixture(t,{tools,onToolCalls:async(items,sig)=>{seen=items;assert.equal(sig.aborted,false);await promise;
    return items.map((i,n)=>({callId:i.callId,output:n?'token: synthetic-secret-marker':'{"status":"completed","result":"合成完成"}'}));}});
  assert.deepEqual(f.input[0].session.tools,tools);
  const item=(call_id,extra={})=>({call_id,name:'whalelife_run_task',...extra});
  f.send('response.function_call_arguments.done',{items:[null,item(''),item('a'),item('a'),item('bad',{arguments:42}),
    item('bad2',{arguments:'s'.repeat(8193)}),item('b',{id:'id',arguments:'{'})]});
  await until(()=>!!seen);assert.deepEqual(seen.map(i=>[i.id,i.callId,i.arguments]),[['','a','{}'],['id','b','{']]);
  f.output('started',1);f.output('delta',1,audio(pcm(7)));await until(()=>f.frames.length===1);assert.equal(f.voice.sendAudio(pcm(3)),true);
  release();await until(()=>f.input.some(m=>m.type==='conversation.item.create'));
  const frames=f.input.filter(m=>m.type==='conversation.item.create');assert.equal(frames.length,1);
  assert.deepEqual(frames[0].items,[{call_id:'a',role:'tool',content:[{type:'input_text',text:'{"status":"completed","result":"合成完成"}'}]},
    {call_id:'b',role:'tool',content:[{type:'input_text',text:'[敏感信息已隐藏]'}]}]);
  assert.ok(!f.input.some(m=>m.type==='response.create'));assert.deepEqual(f.events.filter(e=>e.kind==='tool').map(e=>e.toolState),['running','completed']);
  for(const e of f.events.filter(e=>e.kind==='tool'))assert.deepEqual(Object.keys(e).sort(),['kind','toolState','turnId']);
  f.send('response.function_call_arguments.done',{items:[item('a'),item('b')]});f.send('input_audio_buffer.committed');
  await until(()=>f.events.some(e=>e.kind==='committed'));assert.equal(f.input.filter(m=>m.type==='conversation.item.create').length,1);await f.stop();
});
test('function calling: disabled, thrown, missing and invalid results never echo private errors or auto-resume frames',async t=>{
  for(const onToolCalls of [undefined,async()=>{throw Error(marker);},async()=>[],async()=>[{callId:'other',output:marker}]]){
    const f=await sessionFixture(t,{onToolCalls});
    assert.ok(!Object.hasOwn(f.input[0].session,'tools'));
    f.send('response.function_call_arguments.done',{items:[{call_id:'one',name:'example'}]});
    await until(()=>f.input.some(e=>e.type==='conversation.item.create'));
    const out=f.input.find(e=>e.type==='conversation.item.create');assert.equal(JSON.parse(out.items[0].content[0].text).status,'failed');
    assert.equal(out.items[0].call_id,'one');assert.equal(f.events.at(-1).toolState,'failed');
    secretFree([out,f.events],[marker]);assert.equal(await f.stop(),true);
  }
  const f=await sessionFixture(t,{tools:[]});assert.equal(Object.hasOwn(f.input[0].session,'tools'),false);
  f.send('response.function_call_arguments.done',{error:{message:marker}});await until(()=>!f.voice.status().active);
  assert.equal(f.voice.status().issue,'service');await f.voice.whenClosed();
});
test('function calling: hangup aborts waiter and drops a late tool result',async t=>{
  let release,signal;
  const f=await sessionFixture(t,{onToolCalls:async(items,s)=>{signal=s;await new Promise(r=>release=r);return [{callId:items[0].callId,output:marker}];}});
  f.send('response.function_call_arguments.done',{items:[{call_id:'one',name:'example'}]});
  await until(()=>!!release);assert.equal(await f.stop(),true);assert.equal(signal.aborted,true);release();await delay(5);
  assert.equal(f.input.some(e=>e.type==='conversation.item.create'),false);
});
