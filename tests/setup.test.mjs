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
const noLeak=(result,...keys)=>assert.ok(keys.every(key=>!JSON.stringify(result).includes(key)));
const until=async fn=>{const deadline=Date.now()+5000;while(!await fn()){
  if(Date.now()>deadline)throw Error('fixture deadline');await delay(10);}};
const missing=error=>error?.code==='ENOENT';
async function fixture(t,initial={}){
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
  const controller=new AbortController(),routes=new Map(),cleanup=[];
  const calls={personas:0,sessions:0,saves:0},hooks={beforeSave:null};
  const ctx={signal:controller.signal,
    config:{read:readConfig,save:async(file,value)=>{
      calls.saves++;await hooks.beforeSave?.(file,value);await writeConfig(file,value);
    }},
    personas:{list:()=>{calls.personas++;return [{id:personaId,name}];}},
    sessions:{list:async()=>{calls.sessions++;return [{id:sessionId,name:'  测试会话  '},{id:'unnamed-session'}];},
      context:async()=>{throw Error('history must not be read');}},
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
  return {dir,data,seed,calls,hooks,view,state,save,act,post,readConfig,readKey,close,cleanup,base};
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
  assert.equal(fresh.realtime.enableMusic,false);assert.equal(fresh.realtime.webSearch.enabled,false);
  assert.equal((await fetch(f.base+'setup-view')).status,405);
  await rejected(await f.post('setup-view',undefined,{'X-Whale-Call':'wrong'}),400);
  await rejected(await f.post('setup-view',{}),400);
  assert.equal((await fetch(f.base+'setup-save',{method:'POST',headers:{'X-Whale-Call':'control',
    'Content-Type':'application/json'},body:'x'.repeat(8193)})).status,400);
  const first=await accepted(await f.save(settings(fresh.revision,{voiceKey:f.seed.key,webSearchKey:search})),keys);
  assert.equal(first.state.phase,'direct');assert.equal(first.setup.revision===fresh.revision,false);
  assert.deepEqual(first.state.direct.features,{enableMusic:true,musicEffective:false,webSearchEnabled:true,
    webSearchType:'web_custom_api',voiceKind:'tts3'});
  assert.equal(first.setup.hasVoiceKey,true);assert.equal(first.setup.hasWebSearchKey,true);
  assert.ok(await f.readKey('realtime.key')===f.seed.key&&await f.readKey('websearch.key')===search);
  noLeak([await f.readConfig('direct.json'),await f.readConfig('realtime.json')],...keys);
  assert.equal((await f.readConfig('direct.json')).matchName,name);
  const rev=first.setup.revision,saves=f.calls.saves;
  for(const patch of [{voiceKey:search},{webSearch:{enabled:true,type:'web_custom_api',apiKey:search}},
    {clearVoiceKey:true,voiceKey:f.seed.key},{personaId:'unknown'},{sessionId:'unknown'},
    {publicOrigin:'http://fixture.invalid'},{enableMusic:null},{clearWebSearchKey:'yes'},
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
