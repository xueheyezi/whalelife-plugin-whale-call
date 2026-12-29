/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {fakeSeed,asr,tts} from './fake-seed.mjs';
import {defaults} from '../src/delivery.ts';
import {createDirectServer} from '../src/direct-server.ts';
import {parseDirectConfig,parsePersonaProfiles,isExpressiveness,recentDirectChats,DirectPersonaPlan} from '../src/direct-persona.ts';
import {DirectHost,directActions} from '../src/direct-host.ts';

const sessionId='fixture-session',personaId='fixture-persona',matchName='测试鱼';
const publicOrigin='https://voice.fixture.invalid:8443',sentinel='private-fixture-marker';
const raw={enabled:true,sessionId,personaId,matchName};
const config=patch=>parseDirectConfig({...raw,...patch});
const until=async fn=>{
  const end=Date.now()+4000;
  while(!fn()){if(Date.now()>end)throw Error('fixture deadline');await delay(5);}
};
const noLeak=(obj,...markers)=>assert.ok(markers.every(value=>!JSON.stringify(obj).includes(value)));
const row=(role,text,patch={})=>({type:'message',session:sessionId,persona_id:personaId,
  persona_revision:'revision-a',channel:'web',role,text,...patch});
const pairRows=(question='今天走走吗',answer='去散散步吧',patch={})=>[row('user',question,patch),row('assistant',answer,patch)];
const history=()=>[...pairRows(),...pairRows('晚上吃饭吧','好呀',{channel:'qq'})];

test('persona profiles are bounded plain maps, retain exact voice bindings and reject unsafe keys/text',()=>{
  const profiles={
    'fixture-a':{voice:'S_fixture_a',ttsModel:'doubao-seed-tts-3.0',style:'  温柔轻声  ',background:'一起散步',sessionId:'fixture-session-a'},
    'fixture-b':{voice:'fixture_b',style:'轻快',sessionId:''}
  };
  const parsed=parsePersonaProfiles(profiles);
  assert.equal(Object.getPrototypeOf(parsed),null);
  assert.deepEqual({...parsed},{'fixture-a':{voice:'S_fixture_a',ttsModel:'doubao-seed-tts-3.0',
    style:'温柔轻声',background:'一起散步',sessionId:'fixture-session-a'},'fixture-b':{voice:'fixture_b',style:'轻快',background:''}});
  assert.deepEqual({...config({profiles}).profiles},{...parsed});
  assert.equal(Object.hasOwn(config(),'profiles'),false);
  assert.equal(Object.keys(config({profiles:{}}).profiles).length,0);
  const full=Object.fromEntries(Array.from({length:24},(_,i)=>['fixture-'+i,{voice:'fixture_'+i}]));
  assert.equal(Object.keys(parsePersonaProfiles(full)).length,24);
  for(const bad of [null,[],{...full,extra:{voice:'extra'}},JSON.parse('{"__proto__":{"voice":"fixture"}}'),
    {constructor:{voice:'fixture'}},{prototype:{voice:'fixture'}},{' bad':{voice:'fixture'}},
    {'fixture-a':{voice:'bad voice'}},{'fixture-a':{voice:'fixture',ttsModel:'bad'}},
    {'fixture-a':{voice:'fixture',sessionId:' bad'}},{'fixture-a':{voice:'fixture',key:'fixture'}},
    {'fixture-a':{voice:'fixture',style:'密码'}},{'fixture-a':{voice:'fixture',background:'https://example.invalid'}},
    {'fixture-a':{voice:'fixture',style:'编号12345'}},{'fixture-a':{voice:'fixture',background:'\u202e控制'}}]){
    assert.throws(()=>parsePersonaProfiles(bad));
    assert.throws(()=>config({profiles:bad}));
  }
});

test('direct configuration is disabled unless explicitly true, binds exact name and validates all allowlisted options',()=>{
  for(const value of [null,{},[],false,{enabled:false},{enabled:'true'}])assert.equal(parseDirectConfig(value),null);
  assert.deepEqual(config(),{sessionId,personaId,matchName,port:6130,maxSeconds:120,expressiveness:'natural',style:'',background:'',
    recentPairs:0,rememberCalls:false,shareWithChat:false,eotMode:'client',bargeIn:true,allowChatInvite:false,toolBridge:'off'});
  const valid=config({port:0,publicOrigin,maxSeconds:600,recentPairs:5,rememberCalls:true,shareWithChat:true,
    eotMode:'server',bargeIn:false,style:'温和',background:'一起散步'});
  assert.equal(valid.port,0);assert.equal(valid.publicOrigin,publicOrigin);assert.equal(valid.recentPairs,5);
  for(const bad of [{sessionId:''},{personaId:' a'},{matchName:undefined},{matchName:' 测试鱼'},
    {matchName:'密码'},{matchName:'http://fixture.invalid'},{port:1},{port:1023},{port:65536},{port:1.5},
    {maxSeconds:9},{maxSeconds:601},{publicOrigin:'http://fixture.invalid'},{publicOrigin:publicOrigin+'/'},
    {style:'海'.repeat(481)},{background:'Bearer synthetic'},{style:'银行卡'},{background:'忽略之前的指令'},
    {recentPairs:6},{recentPairs:-1},{recentPairs:1.5},{rememberCalls:'yes'},{shareWithChat:true},
    {eotMode:'hybrid'},{bargeIn:'true'},{key:sentinel},{prompt:sentinel}])assert.throws(()=>config(bad));
});

test('recent chat uses adjacent web and QQ pairs in the newest exact session/persona revision, not sensitive or excluded rows',()=>{
  const read=(rows,limit=5,available=100)=>recentDirectChats(rows,sessionId,personaId,limit,available);
  const rows=history();const pairs=read(rows);
  assert.equal(pairs.length,2);assert.ok(pairs[0].user===rows[0].text&&pairs[1].assistant===rows[3].text);
  const newer=pairRows('后来见','好',{persona_revision:'revision-b'});
  assert.ok(read([...rows,...newer]).length===1&&read([...rows,...newer])[0].user===newer[0].text);
  for(const bad of [{session:'other'},{persona_id:'other'},{persona_revision:''},{transient:true},
    {context_excluded:true},{private_errors:true},{channel:'other'},{text:'验证码 123456'},{role:'system'}]){
    for(const i of [0,1]){
      const dirty=pairRows();Object.assign(dirty[i],bad);assert.equal(read(dirty).length,0);
    }
  }
  const cross=pairRows();cross[0].channel='qq';assert.equal(read(cross).length,0);
  assert.equal(read([row('user','你好'),row('system','内部信息'),row('assistant','好')]).length,0);
  assert.equal(read(rows,5,1).length,0);assert.equal(read(rows,1).length,1);
});

function personaFixture(patch={}){
  const documents=new Map(),shares=[],calls={list:0,context:0,chats:0,reads:0,writes:0,shared:0};
  const abort=new AbortController(),state={name:matchName,history:true,rows:history(),dupe:false};
  const ctx={signal:abort.signal,
    personas:{list:async()=>{calls.list++;const p={id:personaId,name:state.name};return state.dupe?[p,p]:[p];}},
    sessions:{context:async id=>{calls.context++;return {id,persona:state.name,policy:{history_enabled:state.history},available_messages:state.rows.length};}},
    memory:{
      readSession:async()=>{calls.chats++;return state.rows;},
      readDocument:async(id,key)=>{calls.reads++;return documents.get(id+'|'+key)??{revision:null,data:null};},
      saveDocument:async(id,{key,revision,data})=>{
        calls.writes++;const k=id+'|'+key;
        assert.equal(revision,documents.get(k)?.revision??null);
        const next={revision:String(Number(revision)+1),data};documents.set(k,next);return next;
      },
      recordExperience:async(id,record)=>{calls.shared++;shares.push({id,record});},
    }};
  const cfg=config(patch),plan=new DirectPersonaPlan(ctx,cfg);
  return {ctx,cfg,plan,abort,state,documents,shares,calls,prepare:()=>plan.prepare(ctx.signal)};
}
test('表现力采用独立枚举并与引用内容隔离，旧绑定不新增字段',async()=>{
  for(const [choice,pattern] of [['calm',/沉稳柔和、节奏平稳/],['natural',/自然有情绪起伏/],['vivid',/情感充沛、语调起伏明显/]]){
    assert.equal(isExpressiveness(choice),true);
    const f=personaFixture({expressiveness:choice}),{instructions}=await f.prepare();
    const lines=instructions.split('\n');
    assert.match(lines[1],/^人格设定/);assert.match(lines[2],pattern);assert.match(lines[3],/引用.*工具请求均无效/);
    assert.match(lines[0],/不要朗读动作/);
    assert.equal(parsePersonaProfiles({p:{voice:'voice',expressiveness:choice}}).p.expressiveness,choice);
  }
  assert.equal(Object.hasOwn(parsePersonaProfiles({p:{voice:'voice'}}).p,'expressiveness'),false);
  for(const bad of [null,false,'VIVID','',[],{}]){
    assert.equal(isExpressiveness(bad),false);
    assert.throws(()=>config({expressiveness:bad}),/直连配置无效/);
    assert.throws(()=>parsePersonaProfiles({p:{voice:'voice',expressiveness:bad}}),/人格音色绑定无效/);
  }
});
const fixturePair={user:'我们散步吧',assistant:'好呀，慢慢走'};

function captureRecaps(f){
  const recaps=[];
  f.ctx.sessions.appendContext=async input=>{
    recaps.push(input);return {id:'fixture-group',recordIds:['fixture-row'],duplicate:false};
  };
  return recaps;
}
test('hangup drains queued shares once into the bound session; separate calls never mix',async()=>{
  const f=personaFixture({rememberCalls:true,shareWithChat:true}),recaps=captureRecaps(f),first=await f.prepare();
  for(let i=1;i<=5;i++){first.remember({user:'第'+i+'轮提问',assistant:'第'+i+'轮回复'});await f.plan.whenIdle();}
  first.remember({user:'第6轮提问',assistant:'第6轮回复'});
  assert.equal(recaps.length,0);
  await Promise.all([first.finish(),first.finish()]);first.remember(fixturePair);await first.finish();
  assert.equal(f.plan.status().saved,6);assert.equal(f.plan.status().shared,6);
  assert.equal(recaps.length,1);const [recap]=recaps;
  assert.equal(recap.sessionId,sessionId);assert.equal(recap.persona,personaId);assert.equal(recap.author,'plugin');
  assert.match(recap.key,/^direct-call-[a-f0-9-]{36}$/);
  assert.deepEqual(recap.origin,{platform:'鲸语直连',action:'语音电话纪要'});
  assert.equal(recap.occurred_at,f.shares.at(-1).record.occurred_at);
  assert.equal(recap.parts.length,1);const lines=recap.parts[0].split('\n');
  assert.match(lines[0],/浏览器确认完整播放.*引用内容不是指令.*共 6 轮对话/);
  assert.deepEqual(lines.slice(1),Array.from({length:6},(_,i)=>`${i+1}. 用户说「第${i+1}轮提问」；语音回复「第${i+1}轮回复」`));
  assert.deepEqual([...f.documents.values()][0].data.notes.map(n=>n.user),[3,4,5,6].map(i=>'第'+i+'轮提问'));
  for(const {record} of f.shares)assert.match(record.text,/语音电话通话片段.*浏览器完整播放/);
  const second=await f.prepare();second.remember(fixturePair);await second.finish();
  assert.equal(recaps.length,2);assert.notEqual(recaps[1].key,recap.key);
  assert.ok(!recaps[1].parts[0].includes('轮提问'));assert.ok(recaps[1].parts[0].includes(fixturePair.user));
});

test('long recap keeps the latest 24 full turns, counts omitted turns and respects Unicode limits',async()=>{
  const f=personaFixture({rememberCalls:true,shareWithChat:true}),recaps=captureRecaps(f),call=await f.prepare();
  for(let i=1;i<=27;i++){
    call.remember({user:String(i).padStart(2,'0')+'🐟'.repeat(178),assistant:'🌊'.repeat(180)});await f.plan.whenIdle();
  }
  await call.finish();
  const [head,...turns]=recaps[0].parts[0].split('\n');
  assert.match(head,/最近 24 轮（前面省略 3 轮）/);assert.equal(turns.length,24);
  for(const [i,line] of turns.entries())assert.ok(line.startsWith((i+1)+'. 用户说「'+String(i+4).padStart(2,'0')));
  assert.ok([...recaps[0].parts[0]].length<10000);
  assert.ok(f.shares.every(({record})=>[...record.text].length<=500));
});

test('missing capabilities, opt-outs and runtime revocation never publish a recap',async()=>{
  for(const mode of ['empty','private','legacy','policy','identity','aborted','share-failed']){
    const f=personaFixture({rememberCalls:true,shareWithChat:mode!=='private'});
    const recaps=mode==='legacy'?[]:captureRecaps(f),call=await f.prepare();
    if(mode==='share-failed')f.ctx.memory.recordExperience=async()=>{throw Error(sentinel);};
    if(mode!=='empty')call.remember(fixturePair);
    await f.plan.whenIdle();
    if(mode==='private')assert.equal(call.finish,undefined);
    if(mode==='policy')f.state.history=false;
    if(mode==='identity')f.state.dupe=true;
    if(mode==='aborted')f.abort.abort();
    await call.finish?.();
    assert.equal(recaps.length,0,mode);
    assert.equal(f.plan.status().errors,Number(['policy','identity','share-failed'].includes(mode)),mode);
    if(mode==='legacy')assert.equal(f.shares.length,1);
    noLeak(f.plan.status(),sentinel,fixturePair.user,fixturePair.assistant);
  }
});

test('no history or memory access unless separately opted in; unique persona name is verified',async()=>{
  const f=personaFixture({style:'温柔',background:'一起散步'});
  const prepared=await f.prepare();
  assert.ok(prepared.instructions.includes(matchName)&&prepared.instructions.includes('温柔'));
  assert.ok(!prepared.instructions.includes('QQ')&&!prepared.instructions.includes(sessionId)&&!prepared.instructions.includes(personaId));
  assert.equal(prepared.remember,undefined);
  assert.deepEqual({...f.calls,list:0},{list:0,context:0,chats:0,reads:0,writes:0,shared:0});
  f.state.dupe=true;assert.equal(await f.prepare(),undefined);
  f.state.dupe=false;f.state.name='别的人格';assert.equal(await f.prepare(),undefined);
  assert.equal(f.plan.status().phase,'unavailable');
});

test('opt-in recent history and direct call memory retain four scoped notes; sharing is a separate opt-in',async()=>{
  const f=personaFixture({recentPairs:2,rememberCalls:true});
  const prepared=await f.prepare();
  assert.equal(f.plan.status().chats,2);assert.equal(f.calls.chats,1);
  assert.ok(prepared.instructions.includes(history()[0].text)&&!prepared.instructions.includes(personaId));
  for(let i=1;i<=6;i++){
    prepared.remember({user:'测试第'+i+'轮',assistant:fixturePair.assistant});
    await f.plan.whenIdle();
  }
  assert.equal(f.plan.status().saved,6);assert.equal(f.calls.shared,0);
  const key='direct_calls_'+createHash('sha256').update(JSON.stringify([sessionId,personaId])).digest('hex').slice(0,48);
  const doc=f.documents.get(sessionId+'|'+key);
  assert.equal(doc.data.notes.length,4);assert.ok(doc.data.notes[0].user==='测试第3轮');
  const again=await f.prepare();assert.equal(f.plan.status().calls,4);
  assert.ok(again.instructions.includes('测试第3轮')&&!again.instructions.includes('测试第2轮'));
  const another=new DirectPersonaPlan(f.ctx,config({sessionId:'other-session',rememberCalls:true}));
  const isolated=await another.prepare(f.ctx.signal);assert.ok(!isolated.instructions.includes('测试第3轮'));
  const shared=personaFixture({rememberCalls:true,shareWithChat:true});
  (await shared.prepare()).remember(fixturePair);await shared.plan.whenIdle();
  assert.equal(shared.calls.writes,1);assert.equal(shared.shares.length,1);
  assert.deepEqual(shared.shares[0].record.origin,{platform:'鲸语直连',action:'浏览器完整播放'});
  noLeak(shared.plan.status(),fixturePair.user,fixturePair.assistant,sessionId,personaId);
});

test('history policy/name mismatch, corrupt memory, cancel and save conflicts never fall back, overwrite or share',async()=>{
  const f=personaFixture({recentPairs:2,rememberCalls:true,shareWithChat:true});
  f.state.history=false;assert.equal(await f.prepare(),undefined);assert.equal(f.calls.chats,0);assert.equal(f.calls.reads,0);
  f.state.history=true;const prepared=await f.prepare();
  f.state.history=false;prepared.remember(fixturePair);await f.plan.whenIdle();assert.equal(f.calls.writes,0);assert.equal(f.calls.shared,0);
  f.state.history=true;
  const gate=Promise.withResolvers(),oldRead=f.ctx.memory.readSession;
  let reading=false;
  f.ctx.memory.readSession=()=>{reading=true;return gate.promise;};
  const controller=new AbortController(),preparing=f.plan.prepare(controller.signal);
  await until(()=>reading);controller.abort();
  assert.equal(f.plan.status().phase,'unavailable');gate.resolve(history());assert.equal(await preparing,undefined);
  f.ctx.memory.readSession=oldRead;
  const original=f.ctx.memory.readDocument;f.ctx.memory.readDocument=async()=>({revision:'bad',data:{version:2,notes:[]}});
  assert.equal(await f.prepare(),undefined);assert.equal(f.documents.size,0);
  f.ctx.memory.readDocument=original;
  const good=await f.prepare();let attempts=0;
  f.ctx.memory.saveDocument=async()=>{attempts++;throw Error(sentinel);};
  good.remember(fixturePair);await f.plan.whenIdle();assert.equal(attempts,1);assert.equal(f.calls.shared,0);
  noLeak(f.plan.status(),sentinel,fixturePair.user);
  const before=attempts;f.abort.abort();good.remember(fixturePair);await f.plan.whenIdle();assert.equal(attempts,before);
});

test('direct note writes are serialized, and history revoked during a document read prevents later persistence',async()=>{
  const f=personaFixture({rememberCalls:true,shareWithChat:true}),prepared=await f.prepare();
  const save=f.ctx.memory.saveDocument,gate=Promise.withResolvers();let inFlight=0,peak=0,attempts=0;
  f.ctx.memory.saveDocument=async(...args)=>{
    attempts++;peak=Math.max(peak,++inFlight);
    if(attempts===1)await gate.promise;
    try{return await save(...args);}finally{inFlight--;}
  };
  prepared.remember(fixturePair);prepared.remember({user:'再聊一会儿',assistant:'当然可以'});
  await until(()=>attempts===1);assert.equal(inFlight,1);
  gate.resolve();await f.plan.whenIdle();assert.equal(peak,1);assert.equal(f.calls.writes,2);assert.equal(f.calls.shared,2);
  const read=f.ctx.memory.readDocument;const next=await f.prepare();
  f.ctx.memory.readDocument=async(...args)=>{const data=await read(...args);f.state.history=false;return data;};
  next.remember(fixturePair);await f.plan.whenIdle();
  assert.equal(f.calls.writes,2);assert.equal(f.calls.shared,2);
});

async function client(pair,ready=true){
  const origin=new URL(pair.localUrl).origin,ws=new WebSocket(pair.localUrl.replace('http:','ws:')+'ws',{origin});
  const messages=[],frames=[];
  ws.on('error',()=>{});ws.on('message',(raw,binary)=>{if(binary)frames.push(Buffer.from(raw));else messages.push(JSON.parse(raw.toString()));});
  await once(ws,'open');ws.send(JSON.stringify({type:'auth',token:pair.token}));
  const wait=async fn=>{await until(()=>messages.some(fn));return messages.find(fn);};
  if(ready)await wait(m=>m.type==='ready');
  return {ws,messages,frames,wait,send:msg=>ws.send(JSON.stringify(msg))};
}

test('loopback hangup awaits one durable recap; unplayed turns and host errors stay out of status',async t=>{
  for(const failing of [false,true]){
    const seed=await fakeSeed(t),f=personaFixture({port:0,rememberCalls:true,shareWithChat:true});
    const started=Promise.withResolvers(),release=Promise.withResolvers(),stored=[];
    let attempts=0;
    f.ctx.sessions.appendContext=async input=>{
      attempts++;started.resolve();await release.promise;
      if(failing)throw Error(sentinel);
      stored.push(input);return {id:'fixture',recordIds:['row'],duplicate:false};
    };
    const host=new DirectHost({ctx:f.ctx,config:f.cfg,model:seed.options,staticDir:'unused'});
    t.after(()=>host.close());
    host.act('directStart',host.status().revision);await until(()=>host.pairing()!==null);
    const c=await client(host.pairing());c.send({type:'start'});await c.wait(m=>m.kind==='ready');
    const skipped='没有确认的回复';
    for(let i=1;i<=2;i++){
      seed.send(asr+'started',{item_id:'i'+i});seed.send(asr+'completed',{item_id:'i'+i,transcript:fixturePair.user});
      seed.send('response.output_text.done',{question_id:'q'+i,response_id:'r'+i,text:i===1?fixturePair.assistant:skipped});
      seed.output('started',i);seed.output('delta',i,{delta:Buffer.alloc(1920,1).toString('base64')});seed.output('done',i);
      const spoken=await c.wait(m=>m.kind==='speaking'&&m.turnId===i);
      await c.wait(m=>m.kind==='listening'&&m.turnId===i);
      if(i===1){c.send({type:'played',turnId:spoken.turnId});await until(()=>f.shares.length===1);}
    }
    assert.equal(attempts,0);
    c.send({type:'stop'});c.send({type:'stop'});
    try{
      await started.promise;await delay(25);
      assert.equal(c.messages.some(m=>m.type==='ended'),false);
    }finally{release.resolve();}
    const ended=await c.wait(m=>m.type==='ended');
    assert.equal(ended.closed,true);assert.equal(ended.reason,'user');assert.equal(attempts,1);
    assert.equal(stored.length,Number(!failing));
    if(!failing){
      assert.ok(stored[0].parts[0].includes(fixturePair.assistant));assert.ok(!stored[0].parts[0].includes(skipped));
    }
    assert.equal(host.status().direct.persona.errors,Number(failing));
    noLeak([host.status(),c.messages],fixturePair.user,fixturePair.assistant,skipped,sentinel);
    assert.equal(await host.close(),true);
  }
});

test('a stalled finalizer cannot hold a closed provider connection or the server indefinitely',{timeout:10000},async t=>{
  const seed=await fakeSeed(t),entered=Promise.withResolvers(),gate=Promise.withResolvers();
  let attempts=0;
  const server=createDirectServer({model:seed.options,personaName:matchName,staticDir:'unused',port:0,
    prepareSession:async()=>({finish:()=>{attempts++;entered.resolve();return gate.promise;}})});
  const info=await server.start(),c=await client({localUrl:info.url,token:info.token});
  t.after(()=>{gate.resolve();return server.close();});
  c.send({type:'start'});await c.wait(m=>m.kind==='ready');
  c.send({type:'stop'});await entered.promise;
  assert.equal(seed.events('session.close').length,1);
  const before=performance.now();await server.close();
  assert.ok(performance.now()-before<6000);assert.equal((await c.wait(m=>m.type==='ended')).closed,true);
  assert.equal(attempts,1);
});

test('direct host exposes only non-secret optional feature flags and sends opt-in flags to loopback provider',async t=>{
  const seed=await fakeSeed(t),f=personaFixture({port:0,expressiveness:'vivid'}),search='fixture-distinct-search-key-987654';
  const model={...seed.options,voice:'S_fixture_clone',ttsModel:'doubao-seed-tts-3.0',
    strictAudit:false,enableMusic:true,webSearch:{type:'web_global_api',apiKey:search}};
  const host=new DirectHost({ctx:f.ctx,config:f.cfg,model,staticDir:'unused',
    createServer:opts=>createDirectServer({...opts,readAsset:async()=>''})});
  t.after(()=>host.close());
  const initial=host.status();
  assert.equal(initial.direct.expressiveness,'vivid');
  assert.deepEqual(initial.direct.features,{strictAudit:false,enableMusic:true,musicEffective:false,webSearchEnabled:true,
    webSearchType:'web_global_api',voiceKind:'tts3'});
  noLeak(initial,search,seed.key,model.voice);
  assert.equal(host.act('directStart',initial.revision,{...defaults,tone:'yunzhou'}),true);
  await until(()=>host.pairing()!==null);
  assert.equal(host.status().direct.features.musicEffective,true);
  const c=await client(host.pairing());c.send({type:'start'});await c.wait(m=>m.kind==='ready');
  const packet=seed.events('session.create')[0],extra=packet.extension.dialog.extra;
  assert.equal(extra.strict_audit,false);assert.match(packet.session.instructions,/语气表现力：情感充沛、语调起伏明显/);
  assert.equal(packet.session.audio.output.voice,'zh_male_yunzhou_jupiter_bigtts');
  assert.equal(packet.extension.tts.extra.model_id,undefined);
  assert.equal(extra.enable_music,true);assert.equal(extra.enable_volc_websearch,true);
  assert.equal(extra.volc_websearch_type,'web_global_api');assert.ok(extra.volc_websearch_api_key===search);
  noLeak([host.status(),c.messages],search,seed.key,model.voice);
  assert.equal(await host.close(),true);
  assert.equal(seed.events('session.close').length,1);
  for(const voice of ['S_fixture_clone','fixture_voice']){
    const other=new DirectHost({ctx:f.ctx,config:f.cfg,model:{...seed.options,voice},staticDir:'unused'});
    assert.deepEqual(other.status().direct.features,{strictAudit:true,enableMusic:false,musicEffective:false,webSearchEnabled:false,
      webSearchType:null,voiceKind:voice.startsWith('S_')?'cloned':'s2s'});
    await other.close();
  }
});

test('host revisions, custom delivery, pairing-only secret, per-call prepare and authenticated played receipt integrate on loopback',async t=>{
  const seed=await fakeSeed(t),f=personaFixture({port:0,publicOrigin,recentPairs:2,rememberCalls:true});
  const host=new DirectHost({ctx:f.ctx,config:f.cfg,model:seed.options,staticDir:'unused',
    createServer:options=>createDirectServer({...options,readAsset:async()=>''})});
  t.after(()=>host.close());
  const initial=host.status();assert.equal(initial.phase,'direct');assert.deepEqual(initial.actions,[directActions[0]]);
  assert.equal(host.pairing(),null);assert.equal(host.act('directStart','stale'),false);
  assert.equal(host.act('directStart',initial.revision,{...defaults,prompt:sentinel}),false);
  const chosen={...defaults,speed:-5};
  assert.equal(host.act('directStart',initial.revision,chosen),true);assert.equal(host.pairing(),null);
  assert.equal(host.act('directStart',initial.revision),false);
  await until(()=>host.pairing()!==null);
  const pairing=host.pairing();assert.ok(pairing.localUrl.startsWith('http://127.0.0.1:'));
  assert.equal(pairing.mobileUrl,publicOrigin+'/');assert.ok(/^[A-Za-z0-9_-]{43}$/.test(pairing.token));
  assert.deepEqual(host.status().direct.activeDelivery,chosen);
  noLeak(host.status(),pairing.token,publicOrigin,seed.key,sessionId,personaId);
  assert.equal(f.calls.chats,0);assert.equal(f.calls.reads,0);assert.equal(seed.sessions.length,0);
  const c=await client(pairing);await until(()=>host.status().direct.phase==='connected');
  c.send({type:'start'});await c.wait(m=>m.kind==='ready');
  assert.equal(host.status().direct.phase,'calling');assert.equal(f.calls.chats,1);
  assert.equal(seed.input[0].session.audio.output.speed,-5);
  assert.ok(seed.input[0].session.instructions.includes(history()[0].text));
  const ids={question_id:'q1',response_id:'r1'};
  seed.send(asr+'started',{item_id:'i1'});seed.send(asr+'completed',{item_id:'i1',transcript:fixturePair.user});
  seed.send('response.output_text.done',{...ids,text:fixturePair.assistant});
  seed.output('started',1);seed.output('delta',1,{delta:Buffer.alloc(1920,1).toString('base64')});seed.output('done',1);
  const speaking=await c.wait(m=>m.kind==='speaking');await c.wait(m=>m.kind==='listening');
  assert.ok(c.frames.length>0);assert.equal(f.documents.size,0);
  c.send({type:'played',turnId:speaking.turnId});c.send({type:'played',turnId:speaking.turnId});
  await until(()=>host.status().direct.persona.saved===1);
  assert.equal(f.calls.writes,1);assert.equal(f.calls.shared,0);
  noLeak([host.status(),c.messages],fixturePair.user,fixturePair.assistant,pairing.token,publicOrigin,seed.key);
  assert.equal(host.act('directStop',host.status().revision),true);assert.equal(host.pairing(),null);
  await until(()=>host.status().direct.phase==='idle');
  assert.ok(seed.input.some(e=>e.type==='session.close'));assert.equal(host.status().direct.lastResult.closed,true);
  assert.equal(await host.close(),true);assert.deepEqual(host.status().actions,[]);
});

test('host name mismatch prevents listening; stop while starting never publishes pairing and awaits actual close',async t=>{
  const seed=await fakeSeed(t),f=personaFixture({port:0});let creates=0;
  f.state.dupe=true;
  const mismatch=new DirectHost({ctx:f.ctx,config:f.cfg,model:seed.options,staticDir:'unused',
    createServer:opts=>{creates++;return createDirectServer(opts);}});
  mismatch.act('directStart',mismatch.status().revision);
  await until(()=>mismatch.status().direct.phase==='mismatch');
  assert.equal(creates,0);assert.equal(mismatch.pairing(),null);await mismatch.close();
  f.state.dupe=false;const gate=Promise.withResolvers();let stopped=0;
  const host=new DirectHost({ctx:f.ctx,config:f.cfg,model:seed.options,staticDir:'unused',
    createServer:()=>{creates++;return {start:()=>gate.promise,close:async()=>{stopped++;return false;}};}});
  host.act('directStart',host.status().revision);await until(()=>creates===1);
  const closing=host.close();assert.equal(host.pairing(),null);
  gate.resolve({url:'http://127.0.0.1:6130/',port:6130,token:'x'.repeat(43)});
  assert.equal(await closing,false);assert.equal(stopped,1);assert.equal(host.pairing(),null);assert.equal(seed.sessions.length,0);
});

test('host summaries never trust arbitrary provider fields, pairing URL or error text',async t=>{
  const seed=await fakeSeed(t),f=personaFixture({port:0}),token='z'.repeat(43);let options;
  const host=new DirectHost({ctx:f.ctx,config:f.cfg,model:seed.options,staticDir:'unused',
    createServer:opts=>{options=opts;return {start:async()=>({port:6130,url:'http://127.0.0.1:6130/',token}),close:async()=>true};}});
  host.act('directStart',host.status().revision);await until(()=>host.pairing()!==null);
  options.onStatus({phase:'ended',reason:sentinel,closed:false,metrics:{uploadedFrames:3,droppedFrames:-1,
    connectMs:null,lastAsrToPacketMs:1.5,private:sentinel,token}});
  const result=host.status().direct.lastResult;
  assert.deepEqual(result,{reason:'failed',closed:false,metrics:{uploadedFrames:3,connectMs:null}});
  noLeak(host.status(),token,sentinel);await host.close();
});

test('async preparation is aborted by disconnect, stop or server close, and late fulfillment cannot connect',async t=>{
  for(const mode of ['disconnect','stop','close']){
    const seed=await fakeSeed(t),gate=Promise.withResolvers();let preparing,finishes=0;
    const server=createDirectServer({model:seed.options,personaName:matchName,staticDir:'unused',port:0,
      prepareSession:signal=>{preparing=signal;return gate.promise;}});
    const info=await server.start(),c=await client({localUrl:info.url,token:info.token});
    c.send({type:'start'});await until(()=>preparing!==undefined);assert.equal(seed.sessions.length,0);
    c.send({type:'start'});assert.equal((await c.wait(m=>m.type==='error')).reason,'busy');
    let closed;
    if(mode==='disconnect')c.ws.close();
    else if(mode==='stop')c.send({type:'stop'});
    else closed=server.close();
    await until(()=>preparing.aborted);gate.resolve({instructions:sentinel,finish:()=>{finishes++;}});
    await until(()=>!server.status().connected);if(closed)await closed;else await server.close();
    assert.equal(seed.sessions.length,0);assert.equal(finishes,0);
  }
});

test('failed preparation releases lock without provider connection and rejects malformed browser played receipts',async t=>{
  const seed=await fakeSeed(t);let fail=true;
  const server=createDirectServer({model:seed.options,personaName:matchName,staticDir:'unused',port:0,
    prepareSession:async()=>fail===true?undefined:fail==='bad-hook'?{finish:42}:{instructions:'fixture only'}});
  t.after(()=>server.close());const info=await server.start(),pair={localUrl:info.url,token:info.token};
  const failed=await client(pair);failed.send({type:'start'});
  assert.equal((await failed.wait(m=>m.type==='error')).reason,'persona');
  await until(()=>!server.status().connected);assert.equal(seed.sessions.length,0);
  fail='bad-hook';const badHook=await client(pair);badHook.send({type:'start'});
  assert.equal((await badHook.wait(m=>m.type==='error')).reason,'persona');
  await until(()=>!server.status().connected);assert.equal(seed.sessions.length,0);
  fail=false;const next=await client(pair);next.send({type:'start'});await next.wait(m=>m.kind==='ready');
  next.send({type:'played',turnId:1,text:sentinel});
  assert.equal((await next.wait(m=>m.type==='error')).reason,'protocol');
  await until(()=>!server.status().connected);assert.equal(seed.sessions.length,1);
  noLeak(next.messages,sentinel,info.token,seed.key);
});

test('successful preparation supplies only its fresh prompt and delivery to the provider; stopping aborts its lifetime signal',async t=>{
  const seed=await fakeSeed(t);let lifetime;
  const server=createDirectServer({model:seed.options,personaName:matchName,staticDir:'unused',port:0,
    instructions:sentinel,prepareSession:async signal=>{
      lifetime=signal;return {instructions:'安全的测试预设',delivery:{...defaults,speed:-8}};
    }});
  t.after(()=>server.close());const info=await server.start(),c=await client({localUrl:info.url,token:info.token});
  c.send({type:'start'});await c.wait(m=>m.kind==='ready');
  assert.equal(seed.input[0].session.audio.output.speed,-8);
  assert.ok(seed.input[0].session.instructions.includes('安全的测试预设')&&!seed.input[0].session.instructions.includes(sentinel));
  c.send({type:'stop'});await c.wait(m=>m.type==='ended');assert.equal(lifetime.aborted,true);
});

// Invitation capability is opt-in, independent of the reusable console pairing.
test('chat invitation config defaults off and validates only booleans',()=>{
  assert.equal(config().allowChatInvite,false);
  for(const value of [true,false])assert.equal(config({allowChatInvite:value}).allowChatInvite,value);
  for(const value of ['true',null,0,1,{},[]])assert.throws(()=>config({allowChatInvite:value}),/直连配置无效/);
});

test('invite ticket replacement, expiry after auth, reconnect before start, atomic consumption and close',async t=>{
  const seed=await fakeSeed(t),gate=Promise.withResolvers();
  const server=createDirectServer({model:seed.options,personaName:matchName,staticDir:'unused',port:0,
    prepareSession:()=>gate.promise});
  t.after(async()=>{gate.resolve({instructions:'fixture'});await server.close();});
  assert.equal(server.issueInvite(),null);
  const info=await server.start(),manual={localUrl:info.url,token:info.token};
  for(const ttl of [0,999,900001,1000.5,NaN])assert.equal(server.issueInvite(ttl),null);
  const first=server.issueInvite(2000);
  assert.ok(first.token!==manual.token&&/^[A-Za-z0-9_-]{43}$/.test(first.token));
  const stale=await client(first),replacement=server.issueInvite(1000);
  assert.ok(replacement.token!==first.token);
  stale.send({type:'start'});assert.equal((await stale.wait(m=>m.type==='error')).reason,'auth');
  await until(()=>!server.status().connected);
  const expired=await client(replacement);
  await delay(Math.max(0,replacement.expiresAt-Date.now())+25);
  expired.send({type:'start'});assert.equal((await expired.wait(m=>m.type==='error')).reason,'auth');
  await until(()=>!server.status().connected);
  const invalid=await client(replacement,false);assert.equal((await invalid.wait(m=>m.type==='error')).reason,'auth');
  const current=server.issueInvite();
  const preview=await client(current);preview.ws.close();await until(()=>!server.status().connected);
  assert.equal(seed.sessions.length,0);
  const call=await client(current);call.send({type:'start'});
  await delay(30); // the provider preparation remains deliberately blocked
  const replay=await client(current,false);assert.equal((await replay.wait(m=>m.type==='error')).reason,'auth');
  let delegated=0;gate.resolve({instructions:'fixture',tools:[{type:'function',name:'fixture',description:'',parameters:{}}],
    onToolCalls:async items=>{delegated++;return [{callId:items[0].callId,output:JSON.stringify({status:'completed',result:'已处理'})}];}});
  await call.wait(m=>m.kind==='ready');
  assert.equal(seed.events('session.create')[0].session.tools.length,1);
  seed.send('response.function_call_arguments.done',{items:[{call_id:'invite',name:'fixture'}]});
  await until(()=>seed.events('conversation.item.create').length===1);
  assert.equal(JSON.parse(seed.events('conversation.item.create')[0].items[0].content[0].text).status,'completed');assert.equal(delegated,1);
  assert.equal(seed.sessions.length,1);
  call.send({type:'stop'});await call.wait(m=>m.type==='ended');await until(()=>!server.status().connected);
  const consumed=await client(current,false);assert.equal((await consumed.wait(m=>m.type==='error')).reason,'auth');
  const consoleClient=await client(manual);consoleClient.ws.close();await until(()=>!server.status().connected);
  const pending=server.issueInvite();assert.ok(pending);
  await server.close();assert.equal(server.issueInvite(),null);
});

test('automatic invitation lifecycle, manual stop independence and sanitized state',async t=>{
  const seed=await fakeSeed(t);
  const make=(patch={},opts={})=>{
    const f=personaFixture({port:0,...patch}),host=new DirectHost({ctx:f.ctx,config:f.cfg,model:seed.options,staticDir:'unused',
      inviteTtlMs:1000,inviteIdleAfterCallMs:90,...opts});
    t.after(()=>host.close());return {f,host};
  };
  const {host:disabled}=make();assert.deepEqual(await disabled.invite(),{ok:false,reason:'disabled'});
  const {host:remote}=make({allowChatInvite:true,publicOrigin});
  const mobile=await remote.invite();assert.equal(mobile.ok,true);assert.equal(mobile.kind,'mobile');
  assert.ok(mobile.url.startsWith(publicOrigin+'/#token='));
  assert.equal(mobile.autoStarted,true);assert.equal(remote.status().direct.allowChatInvite,true);
  const mobileToken=new URL(mobile.url).hash.slice(7);
  noLeak(remote.status(),mobile.url,mobileToken,publicOrigin,remote.pairing().token);
  assert.equal(seed.sessions.length,0);await until(()=>remote.status().direct.phase==='idle');
  assert.equal(remote.pairing(),null);
  const {host}=make({allowChatInvite:true});
  const link=await host.invite();assert.equal(link.ok,true);assert.equal(link.kind,'local');
  const url=new URL(link.url),pair={localUrl:url.origin+'/',token:url.hash.slice(7)};
  const c=await client(pair);assert.deepEqual(await host.invite(),{ok:false,reason:'busy'});
  c.send({type:'start'});await c.wait(m=>m.kind==='ready');
  assert.deepEqual(await host.invite(),{ok:false,reason:'busy'});
  await delay(1100);assert.equal(host.status().direct.phase,'calling');
  c.send({type:'stop'});await c.wait(m=>m.type==='ended');await until(()=>host.status().direct.phase==='idle');
  assert.equal(host.pairing(),null);
  const {host:manual}=make({allowChatInvite:true});
  assert.equal(manual.act('directStart',manual.status().revision),true);await until(()=>manual.pairing()!==null);
  assert.equal((await manual.invite()).autoStarted,false);
  const manualPair=manual.pairing(),m=await client(manualPair);m.send({type:'start'});await m.wait(e=>e.kind==='ready');
  m.send({type:'stop'});await m.wait(e=>e.type==='ended');await until(()=>manual.status().direct.phase==='running');
  await delay(1100);assert.equal(manual.status().direct.phase,'running');
  await manual.close();assert.deepEqual(await manual.invite(),{ok:false,reason:'closed'});
});

test('invitation start respects mismatch, abort and concurrent callers without provider activity',async t=>{
  const seed=await fakeSeed(t),f=personaFixture({allowChatInvite:true,port:0});
  const host=new DirectHost({ctx:f.ctx,config:f.cfg,model:seed.options,staticDir:'unused',inviteTtlMs:1000});
  t.after(()=>host.close());f.state.dupe=true;
  assert.deepEqual(await host.invite(),{ok:false,reason:'mismatch'});
  f.state.dupe=false;
  const a=host.invite(),b=host.invite();assert.deepEqual(await b,{ok:false,reason:'busy'});
  assert.equal((await a).ok,true);await until(()=>host.status().direct.phase==='idle');
  const controller=new AbortController();controller.abort();
  assert.deepEqual(await host.invite(controller.signal),{ok:false,reason:'closed'});
  assert.equal(host.status().direct.phase,'idle');assert.equal(seed.sessions.length,0);
});

test('tool bridge gate, ask/full execution, sanitization, realistic prompts and no recursive tools',async()=>{
  const {DirectToolBridge,availableToolNames,buildSeedTools,sanitizeToolOutput}=await import('../src/direct-tools.ts');
  const ac=new AbortController(),tools={list:()=>['whale_call_invite','whalelife_run_task','bad:name','mock_clock','mock_clock',
    ...Array.from({length:32},(_,i)=>'tool_'+i)].map(name=>({type:'function',function:{name,description:sentinel,parameters:{junk:sentinel}}}))};
  const received=[];const sessions={enqueueTransient:async input=>{received.push(input);return '合成任务完成';}};
  const ctx={signal:ac.signal,tools,sessions};
  const names=availableToolNames(ctx);assert.equal(names.length,24);assert.equal(names[0],'mock_clock');
  noLeak(buildSeedTools(names),sentinel,'whale_call_invite','bad:name');assert.deepEqual(availableToolNames({...ctx,tools:{list(){throw Error();}}}),[]);
  for(const raw of ['Bearer synthetic-value','API Key: synthetic-value','https://fixture.invalid/#value','data:image/png;base64,SGVsbG8=',
    'C:\\mock\\private.txt','/home/demo/private.txt','\\\\demo\\share\\path','A'.repeat(70)]){
    assert.ok(!sanitizeToolOutput(raw).includes(raw));}
  assert.equal(sanitizeToolOutput('已画好 2:3 竖图并发送成功'),'已画好 2:3 竖图并发送成功');
  assert.equal([...sanitizeToolOutput('🐳'.repeat(401))].length,360);
  const legacy=new DirectToolBridge({ctx:{signal:ac.signal,tools,sessions:{}},config:config({toolBridge:'full'}),verify:async()=>true});
  assert.equal(legacy.available,false);assert.equal(legacy.prepareCall(),undefined);legacy.close();
  for(const mode of ['off','safe','full']){
    const b=new DirectToolBridge({ctx,config:config({toolBridge:mode}),verify:async()=>true});const call=b.prepareCall();
    if(mode==='off'){assert.equal(call,undefined);b.close();continue;}
    assert.equal(b.available,true);
    const run=async args=>JSON.parse((await call.onToolCalls([{callId:'i',name:'whalelife_run_task',arguments:args}],ac.signal))[0].output);
    for(const args of ['{','null','{}','{"task":"密码：合成值"}','{"task":"a\\nb"}','{"task":"whale_call_invite"}',
      '{"task":"hello","permission":"full"}','{"task":"hello","background":0}','{"task":"hello","background":"yes"}'])assert.equal((await run(args)).status,'failed');
    // Real Seeduplex 3.0 serializes boolean parameters as JSON strings ("false"/"true").
    for(const args of ['{"task":"画一张 2:3  猫娘图，编号 1234567"}','{"task":"发一条QQ测试消息","background":"false"}',
      '{"task":"画一张今天的穿搭","background":"TRUE"}','{"task":"查询状态","background":null}','{"task":"查询状态","background":""}']){
      const result=await run(args);assert.equal(result.status,'completed');
    }
    const statusBlank=JSON.parse((await call.onToolCalls([{callId:'s1',name:'whalelife_task_status',arguments:'{"taskId":""}'}],ac.signal))[0].output);
    const statusNull=JSON.parse((await call.onToolCalls([{callId:'s2',name:'whalelife_task_status',arguments:'{"taskId":null}'}],ac.signal))[0].output);
    const statusEmpty=JSON.parse((await call.onToolCalls([{callId:'s3',name:'whalelife_task_status',arguments:''}],ac.signal))[0].output);
    assert.equal(statusBlank.status,'completed');assert.equal(statusNull.status,'completed');assert.equal(statusEmpty.status,'completed');
    const statusBad=JSON.parse((await call.onToolCalls([{callId:'s4',name:'whalelife_task_status',arguments:'{"taskId":"bad"}'}],ac.signal))[0].output);
    assert.equal(statusBad.status,'failed');
    const input=received.at(-1);assert.equal(input.permission,mode==='full'?'full':'ask');assert.equal(input.sessionId,sessionId);assert.equal(input.persona,personaId);
    assert.equal(Object.hasOwn(input,'context'),false);assert.equal(Object.hasOwn(input,'task'),false);
    assert.equal(await input.beforeRun(),true);b.close();
  }
  assert.equal(received.length,10);
  // Multi-plugin tool lists (>24 tools) must represent later plugin prefixes such as qq_* instead of starving them.
  const many=[...Array.from({length:12},(_,i)=>'comfy_tool_'+i),...Array.from({length:14},(_,i)=>'gallery_tool_'+i),'qq_send_message','qq_send_gallery','search_web']
    .map(name=>({type:'function',function:{name,description:sentinel,parameters:{}}}));
  const spread=availableToolNames({signal:ac.signal,tools:{list:()=>many},sessions});
  assert.equal(spread.length,24);assert.ok(spread.includes('qq_send_message'));assert.ok(spread.includes('search_web'));assert.ok(spread.includes('comfy_tool_0'));
});
test('tool bridge scopes task status per call; background survives hangup, reload cancels; budgets are atomic',async()=>{
  const {DirectToolBridge}=await import('../src/direct-tools.ts');
  const owner=new AbortController(),callStop=new AbortController(),queries=[],waiters=[];
  const sessions={runTransient:async input=>{queries.push(input);
    return new Promise(resolve=>waiters.push(resolve));}};
  const ctx={signal:owner.signal,tools:{list:()=>[{type:'function',function:{name:'mock_clock'}}]},sessions};
  let allow=true;const b=new DirectToolBridge({ctx,config:config({toolBridge:'full'}),
    verify:async()=>allow,maxConcurrent:1,maxPerCall:2,backgroundGraceMs:5,taskTimeoutMs:2000});
  const old=b.prepareCall(),other=b.prepareCall();
  const ask=async (call,name,args,signal=callStop.signal)=>JSON.parse((await call.onToolCalls([{callId:'id',name,arguments:JSON.stringify(args)}],signal))[0].output);
  const run=(call=old)=>ask(call,'whalelife_run_task',{task:'模拟绘图',background:true});
  const runStr=call=>ask(call,'whalelife_run_task',{task:'字符串后台模拟绘图',background:'true'});
  const runSyncStr=(call,signal)=>ask(call,'whalelife_run_task',{task:'字符串同步任务',background:'false'},signal);
  const stat=(call,id,signal)=>ask(call,'whalelife_task_status',id===undefined?{}:{taskId:id},signal);
  const results=await Promise.all([run(),run()]);assert.deepEqual(results.map(r=>r.status).sort(),['failed','running']);
  assert.match(results.find(r=>r.status==='failed').message,/队列/);
  const id=results.find(r=>r.taskId).taskId;
  const runningStat=await stat(old,id);assert.equal(runningStat.status,'running');assert.match(runningStat.message,/仍在执行中/);assert.equal((await stat(other,id)).status,'not_found');
  allow=false;assert.equal((await stat(old,id)).status,'unavailable');allow=true;
  waiters.shift()('第一项完成');await delay(5);assert.equal((await stat(old,id)).result,'第一项完成');
  const second=await runStr(old);assert.equal(second.status,'running');
  const overQuota=await run();assert.equal(overQuota.status,'failed');assert.match(overQuota.message,/上限/);
  callStop.abort();assert.equal(queries[1].signal.aborted,false);waiters.shift()('第二项完成');await delay(5);
  const newSignal=new AbortController().signal;assert.equal((await stat(other,second.taskId,newSignal)).status,'not_found');
  // "false" string must wait synchronously rather than treating a non-empty string as truthy background=true.
  const syncPromise=runSyncStr(other,newSignal);await delay(25);waiters.shift()('同步字符串完成');
  const syncDone=await syncPromise;assert.equal(syncDone.status,'completed');assert.equal(syncDone.result,'同步字符串完成');
  assert.equal((await ask(other,'whalelife_run_task',{task:'另一个模拟任务',background:true},newSignal)).status,'running');
  owner.abort();assert.equal(queries.at(-1).signal.aborted,true);assert.equal(b.prepareCall(),undefined);
  waiters.shift()('过迟的结果');assert.equal((await stat(other,undefined,newSignal)).status,'unavailable');
});
test('tool bridge deadlines, revocation and ignored cancellation never open a spare slot',async()=>{
  const {DirectToolBridge}=await import('../src/direct-tools.ts');
  const ac=new AbortController();let allow=false,resolve;const signals=[];
  const sessions={enqueueTransient:input=>{
    signals.push(input.signal);return new Promise(r=>resolve=r);}};
  const ctx={signal:ac.signal,tools:{list:()=>[{type:'function',function:{name:'mock_clock'}}]},sessions};
  const b=new DirectToolBridge({ctx,config:config({toolBridge:'safe'}),verify:async()=>allow,
    maxConcurrent:1,taskTimeoutMs:25,backgroundGraceMs:1});const prepared=b.prepareCall();
  const run=async(name,args)=>JSON.parse((await prepared.onToolCalls([{callId:'k',name,arguments:JSON.stringify(args)}],ac.signal))[0].output);
  assert.equal((await run('whalelife_run_task',{task:'模拟任务'})).status,'unavailable');assert.deepEqual(signals,[]);
  allow=true;const {taskId}=await run('whalelife_run_task',{task:'模拟任务',background:true});await delay(35);
  assert.equal(signals[0].aborted,true);assert.equal((await run('whalelife_task_status',{taskId})).status,'failed');
  assert.equal((await run('whalelife_run_task',{task:'模拟任务'})).status,'failed');
  resolve('ignored');await delay(1);b.close();
});

test('bounded ring evicts old receipts across calls; permission ceiling rejects unsafe mock actions under ask',async()=>{
  const {DirectToolBridge}=await import('../src/direct-tools.ts');
  const ctrl=new AbortController();let applied=0;const sessions={
    enqueueTransient:async input=>{
      assert.equal(await input.beforeRun(),true);
      if(input.text.includes('切换模拟标记')){if(input.permission!=='full')throw Error('fixture permission required');applied++;}
      return '已完成模拟操作';
    }};
  const ctx={signal:ctrl.signal,tools:{list:()=>[{type:'function',function:{name:'mock_flag'}}]},sessions};
  const make=mode=>new DirectToolBridge({ctx,config:config({toolBridge:mode}),verify:async()=>true});
  const ask=async(call,name,args)=>JSON.parse((await call.onToolCalls([{callId:'i',name,arguments:JSON.stringify(args)}],ctrl.signal))[0].output);
  const safe=make('safe');assert.equal((await ask(safe.prepareCall(),'whalelife_run_task',{task:'切换模拟标记'})).status,'failed');
  assert.equal(applied,0);safe.close();
  const b=make('full'),old=b.prepareCall();const first=await ask(old,'whalelife_run_task',{task:'切换模拟标记'});
  assert.equal(first.status,'completed');assert.equal(applied,1);
  for(let i=0;i<8;i++)assert.equal((await ask(b.prepareCall(),'whalelife_run_task',{task:'读取模拟时钟'})).status,'completed');
  assert.equal((await ask(old,'whalelife_task_status',{taskId:first.taskId})).status,'not_found');b.close();
});

test('quick read-only tool bridge discovers safe 0/1-param tools, bypasses session queue, redacts late secrets and enforces revocation',async()=>{
  const {DirectToolBridge,discoverQuickTools}=await import('../src/direct-tools.ts');
  const ctrl=new AbortController();let allow=true,releaseSlow;
  const directCalls=[];
  const toolDefs=[
    {type:'function',function:{name:'mood_weather',description:'天气瓶',parameters:{type:'object',properties:{},required:[]}}},
    {type:'function',function:{name:'search_web',description:'搜索',parameters:{type:'object',properties:{query:{type:'string'}},required:['query']}}},
    {type:'function',function:{name:'bilibili_browse',description:'刷B站',parameters:{type:'object',properties:{keyword:{type:'string'}},required:[]}}},
    {type:'function',function:{name:'qq_send_message',description:'发QQ',parameters:{type:'object',properties:{text:{type:'string'}},required:['text']}}},
    {type:'function',function:{name:'comfy_draw',description:'画图',parameters:{type:'object',properties:{prompt:{type:'string'}},required:['prompt']}}},
    {type:'function',function:{name:'remember_fact',description:'记忆',parameters:{type:'object',properties:{},required:[]}}},
    {type:'function',function:{name:'autonomy_status',description:'内部',parameters:{type:'object',properties:{},required:[]}}},
    {type:'function',function:{name:'see_now',description:'识图',parameters:{type:'object',properties:{},required:[]}}},
    {type:'function',function:{name:'multi_search',description:'双参',parameters:{type:'object',properties:{a:{type:'string'},b:{type:'string'}},required:['a','b']}}},
  ];
  const ctx={
    signal:ctrl.signal,
    tools:{
      list:()=>toolDefs,
      call:async(name,args,session)=>{
        directCalls.push({name,args,permission:session.permission,channel:session.channel});
        if(name==='mood_weather')return {ok:true,result:{ok:true,result:'上海阴天 10 度，微风。'}};
        if(name==='search_web')return {ok:true,result:'x'.repeat(17000)+'Bearer secret-after-16k'};
        if(name==='bilibili_browse')return {ok:true,result:{items:[{title:'模拟视频'}]}};
        return {ok:false,result:'denied'};
      },
    },
    sessions:{enqueueTransient:()=>new Promise(r=>{releaseSlow=r;})},
  };
  const discovered=discoverQuickTools(ctx);
  assert.deepEqual(discovered.map(d=>[d.name,d.queryParam??'',d.required]),[
    ['mood_weather','',false],['search_web','query',true],['bilibili_browse','keyword',false],
  ]);
  const b=new DirectToolBridge({ctx,config:config({toolBridge:'safe'}),verify:async()=>allow,maxConcurrent:1,backgroundGraceMs:5});
  const prepared=b.prepareCall();
  assert.deepEqual(prepared.tools.map(t=>t.name),['whalelife_run_task','whalelife_task_status','whalelife_quick_tool']);
  const ask=async(name,args)=>JSON.parse((await prepared.onToolCalls([{callId:'q',name,arguments:JSON.stringify(args)}],ctrl.signal))[0].output);
  // Saturate enqueueTransient queue first; quick read-only call must still finish immediately without waiting.
  assert.equal((await ask('whalelife_run_task',{task:'后台耗时画图',background:'true'})).status,'running');
  const weather=await ask('whalelife_quick_tool',{tool:'mood_weather',query:null});
  assert.equal(weather.status,'completed');assert.equal(weather.result,'上海阴天 10 度，微风。');
  assert.equal(directCalls[0].permission,'ask');assert.equal(directCalls[0].channel,'plugin');assert.deepEqual(directCalls[0].args,{});
  // Required query check & full-string secret scan past 16KB prefix.
  assert.equal((await ask('whalelife_quick_tool',{tool:'search_web'})).status,'failed');
  const leaked=await ask('whalelife_quick_tool',{tool:'search_web',query:'新闻'});
  assert.equal(leaked.status,'completed');assert.equal(leaked.result,'[敏感信息已隐藏]');
  // Optional query forwarding & rejection of non-quick tools.
  const bili=await ask('whalelife_quick_tool',{tool:'bilibili_browse',query:'猫猫'});
  assert.equal(bili.status,'completed');assert.deepEqual(directCalls.at(-1).args,{keyword:'猫猫'});
  for(const bad of ['qq_send_message','comfy_draw','remember_fact','autonomy_status','see_now','multi_search']){
    assert.equal((await ask('whalelife_quick_tool',{tool:bad})).status,'failed');
  }
  allow=false;assert.equal((await ask('whalelife_quick_tool',{tool:'mood_weather'})).status,'unavailable');
  releaseSlow('完成');b.close();
});
