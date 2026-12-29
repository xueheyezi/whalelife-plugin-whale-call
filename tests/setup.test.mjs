/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdir,mkdtemp,realpath,lstat,rm,readFile,writeFile,copyFile,readdir,link,symlink} from 'node:fs/promises';
import {join,dirname,basename} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {fakeSeed} from './fake-seed.mjs';
import {defaults} from '../src/delivery.ts';
import {manualPreset,oneCall} from '../scripts/manual-seed.mjs';
import {confirmDirect,runDirect} from '../scripts/direct-voice.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const name='测试人格',personaId='fixture-persona',sessionId='fixture-session';
const otherPersona='fixture-persona-b',otherSession='fixture-session-b',otherName='测试人格乙';
const noLeak=(result,...keys)=>assert.ok(keys.every(key=>!JSON.stringify(result).includes(key)));
const until=async fn=>{const deadline=Date.now()+5000;while(!await fn()){
  if(Date.now()>deadline)throw Error('fixture deadline');await delay(10);}};
const missing=error=>error?.code==='ENOENT';
async function fixture(t,initial={},multi=false){
  const parent=join(root,'.artifacts','tests');await mkdir(parent,{recursive:true});
  assert.equal(await realpath(parent),parent);
  assert.equal((await lstat(parent)).isSymbolicLink(),false);
  const dir=await mkdtemp(join(parent,'setup-')),verified=await realpath(dir);
  assert.equal(dirname(verified),parent);assert.ok(basename(verified).startsWith('setup-'));
  const data=join(dir,'data'),src=join(dir,'src');
  // Only code, one local icon and the page are copied, never the owner's
  // config/data or dependencies. The seed endpoint in this disposable copy
  // is replaced before it is imported, so the test cannot reach a provider.
  await mkdir(src);await mkdir(join(dir,'web-call'));
  for(const file of ['index.ts','page.html','web-call/icon-192.png'])await copyFile(join(root,file),join(dir,file));
  for(const file of await readdir(join(root,'src')))if(file.endsWith('.ts'))await copyFile(join(root,'src',file),join(src,file));
  const seed=await fakeSeed(t);
  const target='wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
  const source=await readFile(join(src,'seed.ts'),'utf8');
  assert.equal(source.split(target).length,2);assert.match(seed.url,/^ws:\/\/127\.0\.0\.1:\d+\/voice$/);
  const isolated=source.replace(target,seed.url);assert.ok(!isolated.includes('wss://'));
  await writeFile(join(src,'seed.ts'),isolated);
  // Explicit fixture-only config I/O. No controller is imported from the
  // original checkout, and no real presets are ever read.
  const readConfig=async file=>{
    try{return JSON.parse(await readFile(join(data,file),'utf8'));}
    catch(error){if(missing(error))return null;throw error;}
  };
  const writeConfig=async(file,value)=>{await mkdir(data,{recursive:true});await writeFile(join(data,file),JSON.stringify(value));};
  for(const [file,value] of Object.entries(initial))await writeConfig(file,value);
  const controller=new AbortController(),routes=new Map(),cleanup=[],tools=new Map();
  const calls={personas:0,sessions:0,saves:0,registered:0,unregistered:0},hooks={beforeSave:null};
  const ctx={signal:controller.signal,
    config:{read:readConfig,save:async(file,value)=>{
      calls.saves++;await hooks.beforeSave?.(file,value);await writeConfig(file,value);
    }},
    personas:{list:()=>{calls.personas++;return [{id:personaId,name},...(multi?[{id:otherPersona,name:otherName}]:[])];}},
    sessions:{list:async()=>{calls.sessions++;return [{id:sessionId,name:'  测试会话  '},{id:'unnamed-session'},
      ...(multi?[{id:otherSession,name:'测试会话乙'}]:[])];},
      context:async()=>{throw Error('history must not be read');}},
    tools:{registerTransient:tool=>{
      assert.ok(!tools.has(tool.name));tools.set(tool.name,tool);calls.registered++;
      return ()=>{if(tools.get(tool.name)===tool){tools.delete(tool.name);calls.unregistered++;}};
    }},
    memory:{readSession:async()=>{throw Error('history must not be read');}},
    effect:fn=>{const stop=fn();cleanup.push(stop);return stop;},
    web:{api:(path,handler)=>{routes.set(path,handler);return ()=>routes.delete(path);},
      page:(path,handler)=>{routes.set(path,handler);return ()=>routes.delete(path);}}};
  const server=createServer((req,res)=>{
    const handler=routes.get(req.url);
    if(!handler){res.writeHead(404).end();return;}
    Promise.resolve(handler(req,res,{signal:controller.signal})).catch(()=>{
      if(!res.writableEnded)res.writeHead(500).end();
    });
  });
  let closed=false;
  const close=async()=>{
    if(closed)return;closed=true;
    controller.abort();await Promise.all(cleanup.map(fn=>fn()));
    await new Promise(resolve=>{server.close(()=>resolve());server.closeAllConnections();});
  };
  t.after(async()=>{
    await close();
    const actual=await realpath(dir);
    assert.equal(actual,verified);assert.equal(dirname(actual),parent);
    assert.equal((await lstat(dir)).isSymbolicLink(),false);
    await rm(dir,{recursive:true,force:true});
  });
  const {apply}=await import(pathToFileURL(join(dir,'index.ts')).href);await apply(ctx);
  assert.equal(cleanup.length,1);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port+'/plugins/whale-call/';
  const post=(path,body,headers={})=>fetch(base+path,{method:'POST',
    headers:{'X-Whale-Call':'control',...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},
    ...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const view=async()=>{const response=await post('setup-view');assert.equal(response.status,200);return response.json();};
  const state=async()=> (await post('state')).json();
  const save=body=>post('setup-save',body);
  const act=async(action,revision,extra={})=> post('action',{action,revision,...extra});
  const readKey=async file=>{try{return await readFile(join(data,file),'utf8');}catch(error){if(missing(error))return undefined;throw error;}};
  return {dir,data,seed,calls,hooks,view,state,save,act,post,readConfig,readKey,close,cleanup,base,tools};
}
function settings(revision,patch={}){
  return {revision,enabled:true,personaId,sessionId,port:0,maxSeconds:60,style:'自然轻快',background:'',
    recentPairs:0,rememberCalls:false,shareWithChat:false,eotMode:'client',bargeIn:true,
    voice:'S_fixture_clone',ttsModel:'doubao-seed-tts-3.0',delivery:defaults,enableMusic:true,
    webSearch:{enabled:true,type:'web_custom_api'},...patch};
}
async function accepted(response,keys=[]){
  assert.equal(response.status,200);
  const result=await response.json();assert.equal(result.ok,true);noLeak(result,...keys);return result;
}
async function rejected(response,status,keys=[]){
  assert.equal(response.status,status);noLeak(await response.json(),...keys);
}

test('fresh setup view, distinct credentials, hot reload, preserve/clear keys, busy and revision boundaries',async t=>{
  const f=await fixture(t),search=randomUUID(),keys=[f.seed.key,search];
  assert.equal((await f.state()).phase,'disabled');
  const fresh=await f.view();assert.equal(fresh.available,true);assert.equal(fresh.hasVoiceKey,false);
  assert.equal(fresh.hasWebSearchKey,false);assert.equal(fresh.voicePresets.length,4);
  assert.deepEqual(fresh.personas,[{id:personaId,name}]);
  assert.deepEqual(fresh.sessions,[{id:sessionId,name:'测试会话'},{id:'unnamed-session',name:'unnamed-session'}]);
  assert.equal(fresh.realtime.strictAudit,true);assert.equal(fresh.direct.expressiveness,'natural');
  assert.equal(fresh.realtime.enableMusic,false);assert.equal(fresh.realtime.webSearch.enabled,false);
  assert.equal((await fetch(f.base+'setup-view')).status,405);
  await rejected(await f.post('setup-view',undefined,{'X-Whale-Call':'wrong'}),400);
  await rejected(await f.post('setup-view',{}),400);
  assert.equal((await fetch(f.base+'setup-save',{method:'POST',headers:{'X-Whale-Call':'control',
    'Content-Type':'application/json'},body:'x'.repeat(65537)})).status,400);
  const first=await accepted(await f.save(settings(fresh.revision,{voiceKey:f.seed.key,webSearchKey:search})),keys);
  assert.equal(first.state.phase,'direct');assert.equal(first.setup.revision===fresh.revision,false);
  assert.deepEqual(first.state.direct.features,{strictAudit:true,enableMusic:true,musicEffective:false,webSearchEnabled:true,
    webSearchType:'web_custom_api',voiceKind:'tts3'});
  assert.equal(first.setup.hasVoiceKey,true);assert.equal(first.setup.hasWebSearchKey,true);
  assert.ok(await f.readKey('realtime.key')===f.seed.key&&await f.readKey('websearch.key')===search);
  noLeak([await f.readConfig('direct.json'),await f.readConfig('realtime.json')],...keys);
  assert.equal((await f.readConfig('direct.json')).matchName,name);
  const rev=first.setup.revision,saves=f.calls.saves;
  for(const patch of [{voiceKey:search},{webSearch:{enabled:true,type:'web_custom_api',apiKey:search}},
    {clearVoiceKey:true,voiceKey:f.seed.key},{personaId:'unknown'},{sessionId:'unknown'},
    {publicOrigin:'http://fixture.invalid'},{enableMusic:null},{strictAudit:'false'},{strictAudit:null},{expressiveness:'wrong'},{clearWebSearchKey:'yes'},
    {delivery:{...defaults,untrusted:true}},{enabled:false,maxSeconds:9},{junk:true}]){
    await rejected(await f.save(settings(rev,patch)),400,keys);
  }
  await rejected(await f.save(settings(fresh.revision)),409,keys);
  assert.equal(f.calls.saves,saves);assert.ok(await f.readKey('realtime.key')===f.seed.key&&await f.readKey('websearch.key')===search);
  const next=await accepted(await f.save(settings(rev,{voice:'zh_female_vv_jupiter_bigtts',ttsModel:undefined})),keys);
  assert.equal(next.state.direct.features.musicEffective,true);assert.equal(next.state.direct.features.voiceKind,'s2s');
  assert.ok(await f.readKey('realtime.key')===f.seed.key&&await f.readKey('websearch.key')===search);
  const third=await accepted(await f.save(settings(next.setup.revision,{voice:'zh_female_vv_jupiter_bigtts',ttsModel:'',
    clearWebSearchKey:true,webSearch:{enabled:false,type:'web_global_api'}})),keys);
  assert.equal(third.setup.hasWebSearchKey,false);assert.ok(await f.readKey('websearch.key')===undefined);
  assert.equal(third.state.direct.features.webSearchEnabled,false);
  const start=await f.act('directStart',third.state.revision);assert.equal(start.status,200);
  await until(async()=> (await f.state()).direct?.phase==='running');
  assert.equal((await f.view()).busy,true);
  await rejected(await f.save({revision:third.setup.revision,enabled:false}),409,keys);
  const running=await f.state();assert.equal((await f.act('directStop',running.revision)).status,200);
  await until(async()=> (await f.state()).direct?.phase==='idle');
  const disabled=await accepted(await f.save({revision:third.setup.revision,enabled:false,clearVoiceKey:true}),keys);
  assert.equal(disabled.state.phase,'disabled');assert.equal(disabled.setup.hasVoiceKey,false);
  assert.equal((await f.readConfig('direct.json')).enabled,false);
  assert.equal((await f.readConfig('realtime.json')).enabled,false);
  assert.equal(f.seed.sessions.length,0);assert.equal(f.cleanup.length,1);
});

test('serialized setup saves and rollback preserve prior settings and secrets; hot-reloaded server closes on plugin disable',async t=>{
  const f=await fixture(t),key=f.seed.key,search=randomUUID();
  const first=await accepted(await f.save(settings((await f.view()).revision,{voiceKey:key,webSearchKey:search})),[key,search]);
  const oldDirect=await f.readConfig('direct.json'),oldRealtime=await f.readConfig('realtime.json');
  let fail=true;
  f.hooks.beforeSave=file=>{if(file==='direct.json'&&fail){fail=false;throw Error('fixture write failure');}};
  const replacement=randomUUID();
  await rejected(await f.save(settings(first.setup.revision,{voiceKey:replacement})),503,[key,search,replacement]);
  assert.deepEqual(await f.readConfig('direct.json'),oldDirect);assert.deepEqual(await f.readConfig('realtime.json'),oldRealtime);
  assert.ok(await f.readKey('realtime.key')===key);
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  f.hooks.beforeSave=async file=>{if(file==='realtime.json'){entered.resolve();await gate.promise;}};
  const pending=f.save(settings(first.setup.revision,{voice:'zh_female_vv_jupiter_bigtts',ttsModel:undefined}));
  await entered.promise;
  let viewReturned=false;
  const queuedView=f.view().then(view=>{viewReturned=true;return view;});
  try{
    await rejected(await f.save({revision:first.setup.revision,enabled:false}),409,[key,search]);
    await rejected(await f.act('directStart',first.state.revision),409,[key,search]);
    assert.equal(viewReturned,false);
  }finally{gate.resolve();}
  const result=await accepted(await pending,[key,search]);f.hooks.beforeSave=null;
  assert.equal((await queuedView).revision,result.setup.revision);
  assert.equal(result.state.direct.features.musicEffective,true);
  assert.equal((await f.act('directStart',result.state.revision)).status,200);
  await until(async()=> (await f.state()).direct?.phase==='running');
  const pairRes=await f.post('direct-pairing');assert.equal(pairRes.status,200);
  const pair=await pairRes.json();noLeak(pair,key,search);
  assert.match(pair.localUrl,/^http:\/\/127\.0\.0\.1:\d+\/$/);
  const ws=new WebSocket(pair.localUrl.replace('http:','ws:')+'ws',{origin:new URL(pair.localUrl).origin});
  const events=[];ws.on('error',()=>{});ws.on('message',(raw,binary)=>{if(!binary)events.push(JSON.parse(raw.toString()));});
  await once(ws,'open');ws.send(JSON.stringify({type:'auth',token:pair.token}));
  await until(()=>events.some(e=>e.type==='ready'));ws.send(JSON.stringify({type:'start'}));
  await until(()=>events.some(e=>e.kind==='ready'));
  assert.ok(f.seed.sessions[0]?.authorized);assert.equal(f.seed.events('session.create').length,1);
  const extra=f.seed.events('session.create')[0].extension.dialog.extra;
  assert.equal(extra.enable_music,true);assert.equal(extra.enable_volc_websearch,true);
  assert.ok(extra.volc_websearch_api_key===search);noLeak(await f.state(),key,search,pair.token);
  await f.close();assert.equal(f.seed.events('session.close').length,1);assert.equal(f.cleanup.length,1);
  const probe=createServer(),port=Number(new URL(pair.localUrl).port);
  try{probe.listen(port,'127.0.0.1');await once(probe,'listening');}finally{await new Promise(resolve=>probe.close(()=>resolve()));}
});

test('multi-voice library and two per-persona profiles persist across active switching, omission and explicit removal',async t=>{
  const f=await fixture(t,{},true),key=f.seed.key,search=randomUUID(),keys=[key,search];
  const views=[{id:'S_fixture_a',label:'测试复刻甲',ttsModel:'doubao-seed-tts-3.0'},
    {id:'fixture_s2s_b',label:'测试音色乙'}];
  const profiles={
    [personaId]:{voice:views[0].id,ttsModel:views[0].ttsModel,style:'轻声甲',background:'合成背景甲',sessionId},
    [otherPersona]:{voice:views[1].id,expressiveness:'calm',style:'轻声乙',background:'合成背景乙',sessionId:otherSession}
  };
  const fresh=await f.view();assert.deepEqual(fresh.realtime.customVoices,[]);assert.deepEqual(fresh.direct.profiles,{});
  const first=await accepted(await f.save(settings(fresh.revision,{voiceKey:key,webSearchKey:search,
    voice:views[0].id,ttsModel:views[0].ttsModel,expressiveness:'vivid',strictAudit:false,style:'生效甲',background:'合成背景甲',customVoices:views,profiles})),keys);
  const expected={...profiles,[personaId]:{...profiles[personaId],expressiveness:'vivid',style:'生效甲'}};
  assert.equal(first.setup.realtime.strictAudit,false);assert.equal(first.state.direct.expressiveness,'vivid');
  assert.equal((await f.readConfig('realtime.json')).strictAudit,false);assert.equal((await f.view()).realtime.strictAudit,false);
  assert.deepEqual(first.setup.realtime.customVoices,views);assert.deepEqual(first.setup.direct.profiles,expected);
  assert.equal(first.state.direct.features.musicEffective,false);assert.equal(first.state.direct.persona.name,name);
  noLeak(first.state,...keys,views[0].id,views[1].id,personaId,otherPersona,sessionId,otherSession,'合成背景甲','合成背景乙');
  const second=await accepted(await f.save(settings(first.setup.revision,{personaId:otherPersona,sessionId:otherSession,
    voice:views[1].id,ttsModel:'',expressiveness:'calm',style:'轻声乙',background:'合成背景乙'})),keys);
  assert.equal(second.state.direct.persona.name,otherName);assert.equal(second.state.direct.features.musicEffective,true);
  assert.deepEqual(second.setup.direct.profiles,expected);assert.deepEqual(second.setup.realtime.customVoices,views);
  const savedDirect=await f.readConfig('direct.json'),savedRealtime=await f.readConfig('realtime.json');
  assert.deepEqual(savedDirect.profiles,expected);assert.deepEqual(savedRealtime.customVoices,views);
  assert.equal(savedDirect.expressiveness,'calm');assert.equal(savedRealtime.strictAudit,true);
  assert.equal((await f.view()).direct.expressiveness,'calm');assert.equal((await f.view()).realtime.strictAudit,true);
  assert.equal(savedDirect.personaId,otherPersona);assert.equal(savedRealtime.voice,views[1].id);
  assert.ok(await f.readKey('realtime.key')===key&&await f.readKey('websearch.key')===search);
  const count=f.calls.saves;
  for(const patch of [{customVoices:[...views,views[0]]},{customVoices:[{id:key,label:'合成条目'}]},
    {profiles:{[otherPersona]:{voice:'fixture_voice',expressiveness:'wrong'}}},
    {profiles:{[key]:{voice:'fixture_voice'}}},{profiles:JSON.parse('{"__proto__":{"voice":"fixture"}}')},
    {profiles:{[personaId]:{voice:'fixture_voice',style:'密码'}}},
    {profiles:Object.fromEntries(Array.from({length:24},(_,i)=>['inactive-'+i,{voice:'fixture_voice'}]))}]){
    await rejected(await f.save(settings(second.setup.revision,{personaId:otherPersona,sessionId:otherSession,
      voice:views[1].id,ttsModel:'',...patch})),400,keys);
  }
  assert.equal(f.calls.saves,count);assert.deepEqual(await f.readConfig('direct.json'),savedDirect);
  assert.deepEqual(await f.readConfig('realtime.json'),savedRealtime);
  assert.equal((await f.act('directStart',second.state.revision)).status,200);
  await until(async()=> (await f.state()).direct?.phase==='running');
  const pair=await (await f.post('direct-pairing')).json(),ws=new WebSocket(pair.localUrl.replace('http:','ws:')+'ws',{origin:new URL(pair.localUrl).origin});
  const events=[];ws.on('error',()=>{});ws.on('message',(raw,binary)=>{if(!binary)events.push(JSON.parse(raw.toString()));});
  await once(ws,'open');ws.send(JSON.stringify({type:'auth',token:pair.token}));
  await until(()=>events.some(e=>e.type==='ready'));assert.equal(events.find(e=>e.type==='ready').personaName,otherName);
  ws.send(JSON.stringify({type:'start'}));await until(()=>events.some(e=>e.kind==='ready'));
  const packet=f.seed.events('session.create')[0];assert.ok(packet.session.audio.output.voice===views[1].id);
  assert.equal(packet.extension.dialog.extra.strict_audit,true);assert.match(packet.session.instructions,/语气表现力：沉稳柔和/);
  assert.equal(packet.extension.dialog.extra.enable_music,true);
  noLeak(await f.state(),...keys,views[1].id,otherPersona,otherSession,pair.token);
  assert.equal((await f.act('directStop',(await f.state()).revision)).status,200);
  await until(async()=> (await f.state()).direct?.phase==='idle');
  const removed=await accepted(await f.save(settings(second.setup.revision,{personaId:otherPersona,sessionId:otherSession,
    voice:views[1].id,ttsModel:'',expressiveness:'calm',style:'轻声乙',background:'合成背景乙',customVoices:[],profiles:{}})),keys);
  assert.deepEqual(removed.setup.realtime.customVoices,[]);
  assert.deepEqual(removed.setup.direct.profiles,{[otherPersona]:expected[otherPersona]});
});

test('64 KiB request cap accepts large normalized profiles and rejects excessive total bytes without writing',async t=>{
  const f=await fixture(t),key=f.seed.key,search=randomUUID();
  const fresh=await f.view();
  const makeProfiles=(count,length)=>Object.fromEntries(Array.from({length:count},(_,i)=>[
    i===0?personaId:'inactive-'+i,{voice:'fixture_voice',style:'海'.repeat(length),background:'风'.repeat(length)}]));
  const large=settings(fresh.revision,{voiceKey:key,webSearchKey:search,profiles:makeProfiles(12,350)});
  assert.ok(Buffer.byteLength(JSON.stringify(large))>8192&&Buffer.byteLength(JSON.stringify(large))<65536);
  const saved=await accepted(await f.save(large),[key,search]);assert.equal(Object.keys(saved.setup.direct.profiles).length,12);
  const old=await f.readConfig('direct.json'),saves=f.calls.saves;
  const huge=settings(saved.setup.revision,{profiles:makeProfiles(24,480)});
  assert.ok(Buffer.byteLength(JSON.stringify(huge))>65536);
  await rejected(await f.save(huge),400,[key,search]);
  assert.equal(f.calls.saves,saves);assert.deepEqual(await f.readConfig('direct.json'),old);
});

test('legacy enabled call/manual prevents setup enumeration and mutation even when locked',async t=>{
  for(const [file,otherMode] of [['call.json','call'],['manual.json','manual']]){
    const f=await fixture(t,{[file]:{enabled:true}});
    const view=await f.view();assert.deepEqual(Object.keys(view).sort(),['available','busy','otherMode','revision']);
    assert.equal(view.available,false);assert.equal(view.otherMode,otherMode);
    assert.equal(f.calls.personas,0);assert.equal(f.calls.sessions,0);
    await rejected(await f.save(settings(view.revision)),409);
    assert.equal(f.calls.personas,0);assert.equal(f.calls.sessions,0);assert.equal(f.calls.saves,0);
    await f.close();
  }
});

test('fixed key paths reject links without touching target content; disabled configuration validates optional fields',async t=>{
  const f=await fixture(t),fresh=await f.view();
  await rejected(await f.save({revision:fresh.revision,enabled:false,port:80}),400);
  await rejected(await f.save({revision:fresh.revision,enabled:false,webSearch:{enabled:true,type:'bad'}}),400);
  assert.equal(f.calls.saves,0);
  await mkdir(f.data);
  const target=join(f.dir,'synthetic-owned-key'),original=randomUUID();
  await writeFile(target,original);await link(target,join(f.data,'realtime.key'));
  await rejected(await f.post('setup-view'),503,[original]);
  await rejected(await f.save({revision:fresh.revision,enabled:false,clearVoiceKey:true}),400,[original]);
  assert.ok(await readFile(target,'utf8')===original);assert.equal(f.calls.saves,0);
  // Another fixture uses a junction to an independently created test-owned
  // directory, not any real config/credential directory.
  const g=await fixture(t),revision=(await g.view()).revision,owned=join(g.dir,'owned');
  await mkdir(owned);await symlink(owned,g.data,process.platform==='win32'?'junction':'dir');
  await rejected(await g.post('setup-view'),503);
  await rejected(await g.save({revision,enabled:false,voiceKey:randomUUID()}),400);
  assert.deepEqual(await readdir(owned),[]);
});

test('standalone direct grant extends strictly, retains verified preset name and keeps optional keys in memory only',async()=>{
  const key=randomUUID(),search=randomUUID(),base={direct:true,paid:true,key};
  for(const patch of [{webSearchKey:key},{webSearchKey:'short'},{webSearchEnabled:true},
    {webSearchType:'wrong'},{enableMusic:1},{webSearchEnabled:'yes'},{apiKey:search}]){
    const pipe=new PassThrough(),ctl=new AbortController(),pending=confirmDirect(pipe,ctl,500);
    pipe.write(JSON.stringify({...base,...patch})+'\n');await assert.rejects(pending,e=>!e.message.includes(key)&&!e.message.includes(search));pipe.destroy();
  }
  const preset=manualPreset({provider:'seeduplex',voice:'fixture_voice',delivery:defaults,
    enableMusic:false,webSearch:{enabled:false,type:'web_custom_api'}},{matchName:'小雪鱼',style:'轻声'});
  assert.equal(preset.name,'小雪鱼');
  const pipe=new PassThrough(),ctl=new AbortController(),reports=[];
  let captured,model;
  const task=runDirect(pipe,ctl,value=>reports.push(value),{
    readPreset:async()=>preset,
    oneCall:(p,k,s)=>{const result=oneCall(p,k,s);model=result.model;return result;},
    createServer:options=>{captured=options;return {start:async()=>({url:'http://127.0.0.1:6130/',port:6130,token:'z'.repeat(43)}),close:async()=>true};}
  });
  pipe.write(JSON.stringify({...base,enableMusic:true,webSearchEnabled:true,webSearchType:'web_global_api',webSearchKey:search})+'\n');
  await until(()=>reports.some(p=>p.phase==='ready'));
  assert.equal(captured.personaName,preset.name);assert.equal(model.enableMusic,true);
  assert.equal(model.webSearch.type,'web_global_api');assert.ok(model.webSearch.apiKey===search);
  noLeak(reports,key,search);pipe.write('stop\n');await task;pipe.destroy();
});

test('optional private chat invite: settings migration, validation and scoped tool lifetime',async t=>{
  const f=await fixture(t);
  const fresh=await f.view();assert.equal(fresh.direct.allowChatInvite,false);assert.equal(f.tools.size,0);
  const base={voiceKey:f.seed.key,webSearch:{enabled:false,type:'web_custom_api'}};
  const initial=await accepted(await f.save(settings(fresh.revision,base)),[f.seed.key]);
  assert.equal(initial.setup.direct.allowChatInvite,false);assert.equal(f.tools.size,0);
  for(const allowChatInvite of [null,'true',0,{}])
    await rejected(await f.save(settings(initial.setup.revision,{...base,allowChatInvite})),400,[f.seed.key]);
  const enabled=await accepted(await f.save(settings(initial.setup.revision,{...base,allowChatInvite:true})),[f.seed.key]);
  assert.equal(enabled.setup.direct.allowChatInvite,true);
  assert.equal(enabled.state.direct.allowChatInvite,true);
  assert.equal((await f.readConfig('direct.json')).allowChatInvite,true);
  const tool=f.tools.get('whale_call_invite');assert.ok(tool);assert.equal(f.calls.registered,1);
  const session={id:personaId,personaId,channel:'qq',peer:'direct:synthetic',permission:'full'};
  const denied=await tool.run({},session);assert.equal(denied.content.ok,false);assert.equal(denied.receipt.invited,false);
  const again=await accepted(await f.save(settings(enabled.setup.revision,{...base,allowChatInvite:true})),[f.seed.key]);
  assert.equal(f.tools.size,1);assert.equal(f.calls.registered,2);assert.equal(f.calls.unregistered,1);
  const disabled=await accepted(await f.save(settings(again.setup.revision,{...base,allowChatInvite:false})),[f.seed.key]);
  assert.equal(disabled.setup.direct.allowChatInvite,false);assert.equal(disabled.state.direct.allowChatInvite,false);
  assert.equal(f.calls.unregistered,2);assert.equal(f.tools.size,0);
  const stale=await tool.run({},{...session,id:sessionId});
  assert.equal(stale.content.ok,false);assert.equal(stale.receipt.invited,false);
  const final=await accepted(await f.save(settings(disabled.setup.revision,{...base,allowChatInvite:true})),[f.seed.key]);
  assert.equal(final.setup.direct.allowChatInvite,true);
  await f.close();assert.equal(f.tools.size,0);assert.equal(f.calls.registered,f.calls.unregistered);
  assert.equal(f.seed.sessions.length,0);
});

test('tool settings default off, require exact mode, persist and expose configured versus available distinctly',async t=>{
  const f=await fixture(t);let view=await f.view();assert.equal(view.direct.toolBridge,'off');
  for(const invalid of ['SAFE',true,null,{},'enabled']){
    await rejected(await f.save(settings(view.revision,{toolBridge:invalid,voiceKey:f.seed.key,webSearch:{enabled:false,type:'web_custom_api'}})),400);
  }
  for(const mode of ['safe','full','off']){
    const result=await accepted(await f.save(settings(view.revision,{toolBridge:mode,voiceKey:f.seed.key,webSearch:{enabled:false,type:'web_custom_api'}})));
    assert.equal(result.state.direct.toolBridge,mode);assert.equal(result.state.direct.toolBridgeAvailable,false);
    assert.equal((await f.readConfig('direct.json')).toolBridge,mode);
    view=await f.view();assert.equal(view.direct.toolBridge,mode);
  }
});

test('keepBackgroundCall and recentPairs up to 20 validate strictly and persist through setup',async t=>{
  const f=await fixture(t);let view=await f.view();
  assert.equal(view.direct.keepBackgroundCall,false);assert.equal(view.direct.recentPairs,0);
  const base={voiceKey:f.seed.key,webSearch:{enabled:false,type:'web_custom_api'}};
  for(const patch of [{keepBackgroundCall:'true'},{keepBackgroundCall:1},{recentPairs:21}]){
    await rejected(await f.save(settings(view.revision,{...base,...patch})),400,[f.seed.key]);
  }
  const saved=await accepted(await f.save(settings(view.revision,{...base,keepBackgroundCall:true,recentPairs:20})),[f.seed.key]);
  assert.equal(saved.state.direct.keepBackgroundCall,true);
  assert.equal(saved.setup.direct.keepBackgroundCall,true);
  assert.equal(saved.setup.direct.recentPairs,20);
  const disk=await f.readConfig('direct.json');
  assert.equal(disk.keepBackgroundCall,true);assert.equal(disk.recentPairs,20);
});
