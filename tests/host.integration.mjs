/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { randomInt,randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, writeFile, readFile, readdir, mkdtemp, realpath, lstat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import ts from 'typescript';
import WebSocket from 'ws';
import { fakeMedia, until } from './fake-media.mjs';
import { fakeBridge } from './fake-bridge.mjs';
import { fakeSeed, asr, tts, sample } from './fake-seed.mjs';
import { profile, messages, speak } from './persona-fixture.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { output } from '../scripts/build.mjs';

const host = process.env.WHALELIFE_ROOT?resolve(process.env.WHALELIFE_ROOT):null;
const hostAvailable=!!host&&['runtime','plugin-web','memory','memory-engine','tools'].every(name=>
  existsSync(join(host,'core',name+'.ts')));
// Do not substitute a production installation or install dependencies when
// an independent source fixture has not been explicitly provided.
const test=(name,options,fn)=>{
  if(typeof options==='function'){fn=options;options={};}
  return nodeTest(name,{...options,skip:hostAvailable?options.skip:'WHALELIFE_ROOT independent source fixture unavailable'},fn);
};
const fromHost = name => import(pathToFileURL(join(host, 'core', name + '.ts')).href);
// Fresh headless profiles only. Each page additionally intercepts every
// request outside its exact loopback fixture URL.
const safeChrome=chromium=>chromium.launch({channel:'chrome',headless:true,args:[
  '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio',
  '--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run',
  '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
]});

async function isolatedDirectory(t){
  const project=await realpath(process.cwd()),parent=join(project,'.artifacts','tests');
  await mkdir(parent,{recursive:true});
  if(await realpath(parent)!==parent||(await lstat(parent)).isSymbolicLink())throw Error('fixture parent is not local');
  const root=await mkdtemp(join(parent,'host-')),created=await realpath(root);
  if(dirname(created)!==parent||!basename(created).startsWith('host-'))throw Error('fixture path escaped');
  t.after(async()=>{
    const actual=await realpath(root).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(actual===null)return;
    if(actual!==created||dirname(actual)!==parent||(await lstat(root)).isSymbolicLink())throw Error('fixture cleanup refused');
    await rm(root,{recursive:true,force:true,maxRetries:3});
  });
  return root;
}
async function disposablePackage(t){
  const root=await isolatedDirectory(t),plugin=join(root,'plugins','whale-call');
  await cp(output,plugin,{recursive:true});
  // The real diagnostic function enumerates Windows QQ/audio endpoints.
  // Keep the production source/build untouched and replace that function
  // only in each newly created fixture with the existing pure assessment.
  const diagnostics=join(plugin,'src','diagnostics.ts'),source=await readFile(diagnostics,'utf8');
  const boundary=source.indexOf('export async function diagnose(');
  assert.ok(boundary>0);
  await writeFile(diagnostics,source.slice(0,boundary)+[
    'export async function diagnose(signal:AbortSignal){',
    '  signal.throwIfAborted();',
    "  if(process.platform!=='win32'||process.arch!=='x64')throw Error('fixture platform');",
    '  return assess({versions:[],hash:null,endpoints:[],listeners:[]});',
    '}',
  ].join('\n'));
  const data=join(plugin,'data');await mkdir(data);
  return {root,plugin,data};
}
async function seedFixture(data,seed,noKey=false,fresh=false){
  // Only a disposable copy may connect, and only to a loopback mock.
  const source=join(data,'..','src','seed.ts'),code=await readFile(source,'utf8');
  const target='wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
  assert.match(seed.url,/^ws:\/\/127\.0\.0\.1:\d+\/voice$/);
  assert.equal(code.split(target).length,2);
  const local=code.replace(target,seed.url);assert.ok(!local.includes('wss://'));
  await writeFile(source,local);
  if(!fresh){
    await writeFile(join(data,'realtime.json'),JSON.stringify({enabled:true,provider:'seeduplex'}));
    if(!noKey)await writeFile(join(data,'realtime.key'),seed.key);
  }
}

test('按宿主导出的真实类型检查发布入口', async () => {
  const pkg = JSON.parse(await readFile(join(host, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'whalelife');
  const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile).config;
  config.compilerOptions.paths.whalelife = [resolve(host, pkg.exports)];
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, process.cwd());
  const program = ts.createProgram([join(output, 'index.ts')], parsed.options);
  const norm = p => p.replaceAll('\\', '/');
  const outPrefix = process.platform === 'win32' ? norm(output).toLowerCase() : norm(output);
  const inOutput = fileName => {
    const f = process.platform === 'win32' ? norm(fileName).toLowerCase() : norm(fileName);
    return f.startsWith(outPrefix);
  };
  const errors = ts.getPreEmitDiagnostics(program).filter(d => !d.file || inOutput(d.file.fileName));
  assert.equal(errors.length, 0, errors.map(e => ts.flattenDiagnosticMessageText(e.messageText, '\n')).join('\n'));
});

async function withHost(t, bridge, verify) {
  const { Runtime } = await fromHost('runtime');
  const { PluginWebRegistry } = await fromHost('plugin-web');
  const {root,data}=await disposablePackage(t);
  if (bridge) {
    if (bridge.binding) await writeFile(join(data,'call.json'),JSON.stringify(bridge.binding));
    if (bridge.direct) await writeFile(join(data,'direct.json'),JSON.stringify(bridge.direct));
    if (bridge.token) await writeFile(join(data,'control.token'),bridge.token);
    if (bridge.manual) {
      await writeFile(join(data,'manual.json'),JSON.stringify(bridge.manual));
      // Replace exactly one adapter in the disposable package, never in the
      // checkout or build output. No executable, device, service or real UI.
      await writeFile(join(data,'..','src','manual-win.ts'),[
        "import {appendFileSync} from 'node:fs';",
        "const mark=(s:string)=>appendFileSync(new URL('../data/mock-panel.log',import.meta.url),s+'\\n');",
        "export const openWindowsPanel:import('./manual.ts').OpenPanel=async(_root,preset,signal,report)=>{",
        "  signal.throwIfAborted();mark(preset?'voice':'drill');report('panel-ready');",
        "  report(JSON.stringify({speaker:'ready',mic:'ready',stable:true,otherCapture:false,otherPlayback:false}));",
        "  report('mock-private-output');",
        // A real window confirms shutdown on its next UI tick, after abort returns.
        "  await new Promise<void>(resolve=>signal.addEventListener('abort',()=>setTimeout(()=>{mark('closed');resolve()},60),{once:true}));",
        "};",
      ].join('\n'));
      bridge.panelEvents=async()=>{
        try {return (await readFile(join(data,'mock-panel.log'),'utf8')).trim().split('\n')}
        catch(e) {if (e.code==='ENOENT')return [];throw e}
      };
    }
    if (bridge.media) {
      const {token,...settings} = bridge.media.config;
      await writeFile(join(data,'media.json'), JSON.stringify(settings));
      await writeFile(join(data,'media.token'),token);
    }
    if (bridge.seed) {
      await seedFixture(data,bridge.seed,bridge.noKey,bridge.freshSetup);
      if (bridge.profile) await writeFile(join(data,'persona.json'),JSON.stringify(bridge.profile));
    }
  }
  const logger = { secrets: [], log() {}, debug() {}, info() {}, warn() {}, error() {} };
  const runtime = new Runtime(root, logger);
  const routes = new PluginWebRegistry();
  const server = createServer(async (req, res) => {
    try {
      if (!await routes.serve(req.method, req.url, req, res)) res.writeHead(404).end();
    } catch { res.writeHead(500).end(); }
  });
  try {
    const {Memory}=await fromHost('memory');
    const {MemoryEngine}=await fromHost('memory-engine');
    const {Tools}=await fromHost('tools'),tools=new Tools(logger,bridge?.toolOverrides??{});
    if(bridge?.diagnostics)tools.diagnostics=bridge.diagnostics;
    if(bridge?.mockDelegation){
      tools.register({name:'fixture_clock',owner:'fixture-owner',description:'private fixture description',schema:{},
        danger:'safe',run:()=>{throw Error('Only the mock session may answer');}});
      if(bridge.quickTool)tools.register({name:'fixture_weather',owner:'fixture-owner',description:'private weather description',schema:{},
        danger:'safe',run:async(_args,session)=>({ok:true,result:'模拟晴天 22 度·'+session.permission})});
    }
    if(bridge?.extraTools)for(const spec of bridge.extraTools)tools.register(spec);
    if(Array.isArray(bridge?.trustedReadOnlyTools)&&bridge.trustedReadOnlyTools.length){
      const trusted=new Set(bridge.trustedReadOnlyTools);
      const origList=tools.list.bind(tools);
      tools.list=()=>origList().map(item=>trusted.has(item.function?.name)?{...item,danger:'safe',readOnly:true}:item);
    }
    await runtime.builtin('tools',tools);
    const {prepareSessionBackground}=await fromHost('session-background');
    const memory=new Memory(join(root,'memory'),logger);
    await memory.init();
    await memory.saveSessionMeta('demo-session',{});
    memory.engine=new MemoryEngine(memory);
    if (bridge?.fixtures) for (const row of bridge.fixtures) await memory.appendEvent(row);
    const context=async(id,persona)=>{
      assert.ok(id==='demo-session'&&persona==='demo-persona'||
        bridge?.multiPersona&&id==='demo-session-b'&&persona==='demo-persona-b');
      if (bridge?.onContext) await bridge.onContext();
      const extraPolicy=typeof bridge?.policy==='function'?await bridge.policy(id,persona):(bridge?.policy??{});
      const avail=typeof bridge?.availableMessages==='function'?await bridge.availableMessages(id,persona):(bridge?.availableMessages??8);
      const rev=typeof bridge?.personaRevision==='function'?await bridge.personaRevision(id,persona):bridge?.personaRevision;
      return {id,persona:persona==='demo-persona-b'?'小汐':'小潮',
        ...(rev!==undefined?{persona_revision:rev}:{}),
        policy:{history_enabled:bridge?.history!==false,history_scope:'session',...extraPolicy},available_messages:avail};
    };
    await runtime.builtin('memory',memory);
    await runtime.builtin('sessions', { plugin: (owner,signal) => ({
      ...(bridge?.isolatedContext?{isolatedContext:true}:{}),
      ...(bridge?.mockDelegation?{enqueueTransient:input=>bridge.mockDelegation(input,tools)}:{}),
      list: async () => [{ id: 'demo-session' },
      ...(bridge?.multiPersona?[{id:'demo-session-b',name:'合成会话乙'}]:[])], context,
      appendContext:async input=>{
        const batch=prepareSessionBackground(owner,input),info=await context(batch.sessionId,batch.persona);
        const check=()=>{signal.throwIfAborted();assert.notEqual(bridge?.history,false);};
        return memory.appendContext(batch,{persona_id:batch.persona,persona_name:info.persona,persona_revision:'version-a'},check);
      } }) });
    await runtime.builtin('personas', { list: () => [{ id:'demo-persona',name:'小潮',model:null },
      ...(bridge?.multiPersona?[{id:'demo-persona-b',name:'小汐',model:null}]:[])] });
    await runtime.builtin('web', { registerPlugin: routes.register.bind(routes) });
    await runtime.bus.start();
    await runtime.loadPath('whale-call');
    const entry = runtime.list().find(item => item.id === 'whale-call');
    assert.equal(entry?.status, 'active', entry?.error);
    assert.equal(routes.pages().length, 1);
    // Windows may allocate a low ephemeral port forbidden by both Fetch and Chrome.
    for (let attempt=0; ; attempt++) {
      server.listen(randomInt(49152,65536),'127.0.0.1');
      try {
        await once(server,'listening');
        break;
      } catch (error) {
        if (attempt>=9 || !['EADDRINUSE','EACCES'].includes(error.code)) throw error;
      }
    }
    const base = 'http://127.0.0.1:' + server.address().port + '/plugins/whale-call/';
    await verify(base,memory,{data,tools});
    await runtime.stop('whale-call');
    if (bridge?.afterStop) await bridge.afterStop();
    assert.ok(!tools.list().some(t=>t.function.name==='whale_call_invite'));
    assert.equal(routes.pages().length, 0);
    assert.equal((await fetch(base + 'diagnose',{method:'POST'})).status, 404);
    assert.equal((await fetch(base + 'settings')).status, 404);
    assert.equal((await fetch(base + 'state',{method:'POST'})).status, 404);
    assert.equal((await fetch(base + 'action',{method:'POST'})).status, 404);
    assert.equal((await fetch(base + 'direct-pairing',{method:'POST',headers:{'X-Whale-Call':'control'}})).status,404);
    assert.equal((await fetch(base + 'setup-view',{method:'POST',headers:{'X-Whale-Call':'control'}})).status,404);
    assert.equal((await fetch(base + 'setup-save',{method:'POST',headers:{'X-Whale-Call':'control'}})).status,404);
  } finally {
    try{await runtime.stop('whale-call');}catch{/* Also revoke a failed disposable test. */}
    server.close();
    server.closeAllConnections();
    runtime.beginClose();
    await routes.close();
    await runtime.bus.stop();
  }
}

test('临时宿主通过 loadPath 加载插件，检查设置页、请求边界与停用清理', {timeout: 35000}, async t => {
  await withHost(t, null, async base => {
    const state = await fetch(base+'state',{method:'POST'});
    assert.equal((await state.json()).phase,'disabled');
    const page = await fetch(base + 'settings');
    assert.equal(page.status, 200);
    const settingsHtml=await page.text();
    assert.match(settingsHtml, /检查通话环境/);
    assert.match(settingsHtml, /src="data:image\/png;base64,iVBOR/);
    assert.doesNotMatch(settingsHtml, /\{\{whaleIcon\}\}/);
    const post = body => fetch(base + 'diagnose', {method:'POST', body});
    assert.equal((await post('ignored')).status, 400);
    const result = await post();
    assert.equal(result.status, process.platform === 'win32' && process.arch === 'x64' ? 200 : 503);
    if (result.ok) {
      const json = await result.json();
      assert.equal(json.callVerified, false);
      assert.equal(json.checks.length, 5);
      assert.deepEqual(Object.keys(json).sort(), ['callVerified','checks','component','pairs']);
    }
  });
});

test('插件子进程在模拟桥接收来电，拒接、接听、挂断和主动拨号', {timeout:30000}, async t => {
  const bridge = await fakeBridge(t);
  const {state, commands, incoming, outgoing} = bridge;
  await withHost(t,bridge, async base => {
    const waitFor = async predicate => {
      let view;
      for (let i=0;i<70;i++) {
        view = await (await fetch(base+'state',{method:'POST'})).json();
        if (predicate(view)) return view;
        await delay(60);
      }
      assert.fail('未到达预期状态 ' + JSON.stringify(view));
    };
    const action = async (action,revision,extra={}) => fetch(base+'action',{
      method:'POST',headers:{'Content-Type':'application/json','X-Whale-Call':'control'},
      body:JSON.stringify({action,revision,...extra}),
    });
    const idle = await waitFor(v => v.phase==='idle');
    assert.equal((await action('dial',idle.revision,{target:'10000009'})).status,400);
    assert.equal((await fetch(base+'action',{method:'POST',body:'{}'})).status,400);
    assert.deepEqual(commands,[]);
    state.call={...incoming};
    let ring = await waitFor(v => v.phase==='ringing');
    assert.equal((await action('dial',idle.revision)).status,409);
    assert.equal((await action('reject',ring.revision)).status,200);
    state.call.phase='ended';
    await waitFor(v => v.actions.includes('dial'));
    state.call={...incoming,id:'incoming-b'};
    ring = await waitFor(v => v.actions.includes('accept'));
    const accepted = await action('accept',ring.revision);
    assert.equal(accepted.status,200,await accepted.text());
    state.call.phase='connected';
    const live = await waitFor(v => v.actions.includes('hangup'));
    assert.equal((await action('hangup',live.revision)).status,200);
    state.call.phase='ended';
    const ended = await waitFor(v => v.actions.includes('dial'));
    assert.equal((await action('dial',ended.revision)).status,200);
    state.call={...outgoing,phase:'calling'};
    const call = await waitFor(v => v.phase==='calling');
    assert.equal((await action('hangup',call.revision)).status,200);
    assert.deepEqual(commands.map(c => c.operation),['reject','accept','hangup','dial','hangup']);
    assert.equal(commands[3].peerUin,bridge.binding.peerId);
    assert.equal(commands[4].callId,outgoing.id);
  });
});

test('设置页未打开时后台自动接听新来电且停用后停止监听', {timeout:15000}, async t => {
  const bridge = await fakeBridge(t);
  bridge.binding.autoAnswer = true;
  let checks = 0;
  const status = bridge.controller.status;
  bridge.controller.status = () => { checks++; return status(); };
  await withHost(t,bridge, async () => {
    for (let i=0; !checks && i<50; i++) await delay(50);
    assert.ok(checks > 0);
    bridge.state.call = {...bridge.incoming};
    for (let i=0; !bridge.commands.length && i<70; i++) await delay(50);
    assert.deepEqual(bridge.commands.map(c=>c.operation),['accept']);
    await delay(850);
    assert.equal(bridge.commands.length,1);
  });
  const before = checks;
  await delay(850);
  assert.equal(checks,before);
});

if (process.env.WHALECALL_PLAYWRIGHT) test('Chrome 小屏通话面板二次确认和取消拨号', {timeout:30000}, async t => {
  const bridge = await fakeBridge(t);
  const {chromium} = await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
  await withHost(t,bridge, async base => {
    const browser = await safeChrome(chromium);
    try {
      const page = await browser.newPage({viewport:{width:365,height:760}});
      const errors = [];
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',route=>route.request().url().startsWith(base)?route.continue():route.abort());
      await page.goto(base+'settings');
      const click = name => page.getByRole('button',{name,exact:true}).click({timeout:4500});
      await click('拨打电话');
      await click('取消');
      assert.equal(bridge.commands.length,0);
      await click('拨打电话');
      await click('确认拨打');
      await page.getByText('指令已提交',{exact:false}).waitFor({timeout:5000});
      assert.equal(bridge.commands.length,1);
      bridge.state.call={...bridge.outgoing,phase:'connected'};
      await page.getByText('通话中',{exact:true}).waitFor({timeout:4000});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      assert.ok(!(await page.locator('body').innerText()).includes(bridge.binding.peerId));
      await click('挂断');
      await page.waitForResponse(res => res.url().endsWith('/state'), {timeout:4000});
      assert.deepEqual(bridge.commands.map(c=>c.operation),['dial','hangup']);
      assert.deepEqual(errors,[]);
    } finally { await browser.close(); }
  });
});

test('隔离宿主仅在已绑定电话接通后启用收发，撤销路由立即停音', {timeout:20000}, async t=>{
  const b=await fakeBridge(t);
  const f=b.media=await fakeMedia(t);
  b.state.call={...b.incoming};
  await withHost(t,b,async base=>{
    const read=async()=> (await fetch(base+'state',{method:'POST'})).json();
    const act=(action,revision)=>fetch(base+'action',{method:'POST',headers:{'Content-Type':'application/json',
      'X-Whale-Call':'control'},body:JSON.stringify({action,revision})});
    const wait=async test=>{
      let view;
      for(let i=0;i<110;i++) {
        view=await read();
        if(test(view)) return view;
        await delay(45);
      }
      assert.fail(JSON.stringify(view));
    };
    const ringing=await wait(v=>v.phase==='ringing');
    assert.equal(ringing.audio.phase,'waiting');
    assert.equal(f.opened(),0);
    b.state.call.phase='connected';
    const timer=setInterval(()=>f.capture(),20);
    try {
      const live=await wait(v=>v.audio?.phase==='ready');
      assert.ok(live.audio.received>0);
      assert.equal(f.writes.length,0);
      assert.equal((await act('tone',ringing.revision)).status,409);
      assert.equal((await act('tone',live.revision)).status,200);
      await until(()=>f.writes.length>0);
      assert.equal((await act('clear',live.revision)).status,200);
      await until(()=>f.clears()===1);
      assert.ok(f.writes.length<20);
      b.state.host.routeReady=false;
      const stopped=await wait(v=>v.audio?.phase==='waiting');
      assert.equal(stopped.audio.received,0);
      assert.equal((await act('tone',live.revision)).status,409);
      assert.ok(!JSON.stringify(live).includes(f.config.token));
    } finally { clearInterval(timer); }
  });
});

if (process.env.WHALECALL_PLAYWRIGHT) test('Chrome 音频面板显示接收进度并可发送单次测试音', {timeout:25000},async t=>{
  const b=await fakeBridge(t);
  const f=b.media=await fakeMedia(t);
  b.state.call={...b.incoming,phase:'connected'};
  const {chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
  await withHost(t,b,async base=>{
    const browser=await safeChrome(chromium);
    const timer=setInterval(()=>f.capture(),20);
    try {
      const page=await browser.newPage({viewport:{width:365,height:760}});
      await page.route('**/*',route=>route.request().url().startsWith(base)?route.continue():route.abort());
      await page.goto(base+'settings');
      await page.getByText('收发就绪',{exact:true}).waitFor({timeout:6000});
      assert.equal(f.writes.length,0);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.locator('#tone').click({timeout:3000});
      await page.getByText('已播 20 帧',{exact:false}).waitFor({timeout:4500});
      assert.match(await page.locator('#localTimes').textContent(),/P95（最近 20 帧）\d+ ms/);
      assert.equal(f.writes.length,20);
      assert.ok(!JSON.stringify(await page.content()).includes(f.config.token));
    } finally {
      clearInterval(timer);
      await browser.close();
    }
  });
});

function speechPanel(base) {
  const act=(action,revision,extra={})=>fetch(base+'action',{method:'POST',headers:{
    'Content-Type':'application/json','X-Whale-Call':'control'},body:JSON.stringify({action,revision,...extra})});
  const wait=async check=>{
    let view;
    for (let i=0;i<120;i++) {
      view=await (await fetch(base+'state',{method:'POST'})).json();
      if (check(view)) return view;
      await delay(35);
    }
    assert.fail('等待通话状态超时 '+JSON.stringify(view));
  };
  return {act,wait};
}

const deskConfig=()=>({enabled:true,toolsRoot:'C:/stage-nine-fixture',personaId:'demo-persona',
  preset:{name:'小潮',style:'本回归的私有语气',delivery:{tone:'vivi',speed:0,loudness:0,normalize:false,interruption:'instant'}}});

const directOrigin='https://direct.fixture.invalid:8443';
const directConfig=(patch={})=>({enabled:true,sessionId:'demo-session',personaId:'demo-persona',matchName:'小潮',
  port:0,maxSeconds:120,publicOrigin:directOrigin,style:'本次测试语气温和',background:'一起散步',
  recentPairs:2,rememberCalls:true,shareWithChat:true,...patch});
const directRows=()=>[
  ...messages('direct-qq','测试月亮话题','一起去看'),
  ...messages('direct-web','测试网页聊天','好呀等一下',{channel:'web',origin:{plugin:'web',channel:'web'}}).slice(0,2),
];
const confirmedUser='测试完整播放的摘录',confirmedAnswer='测试已完整听到的回答';
const interruptedUser='测试撤销摘录',interruptedAnswer='测试未完成回答';
function safe(obj,...markers){assert.ok(markers.every(marker=>!JSON.stringify(obj).includes(marker)));}
function directApi(base){
  const header={'X-Whale-Call':'control'};
  const state=async()=> (await fetch(base+'state',{method:'POST'})).json();
  const act=(action,revision,extra={})=>fetch(base+'action',{method:'POST',headers:{...header,'Content-Type':'application/json'},
    body:JSON.stringify({action,revision,...extra})});
  const pairing=(options={})=>fetch(base+'direct-pairing',{method:'POST',headers:header,...options});
  const wait=async predicate=>{
    for(let i=0;i<120;i++){
      const result=await state();if(predicate(result))return result;await delay(35);
    }
    throw Error('direct host fixture deadline');
  };
  return {header,state,act,pairing,wait};
}
function chunkedPairing(base){
  return new Promise((resolve,reject)=>{
    const req=request(new URL('direct-pairing',base),{method:'POST',headers:{'X-Whale-Call':'control','Transfer-Encoding':'chunked'}},res=>{
      const status=res.statusCode;res.resume();res.on('end',()=>resolve(status));
    });
    req.on('error',reject);req.write('x');req.end();
  });
}
async function directClient(pair,ready=true){
  const origin=new URL(pair.localUrl).origin;
  const ws=new WebSocket(pair.localUrl.replace('http:','ws:')+'ws',{origin}),events=[],frames=[];
  ws.on('error',()=>{});
  ws.on('message',(raw,binary)=>{if(binary)frames.push(Buffer.from(raw));else events.push(JSON.parse(raw.toString()));});
  await once(ws,'open');
  const send=message=>ws.send(JSON.stringify(message));
  const wait=async predicate=>{await until(()=>events.some(predicate));return events.find(predicate);};
  send({type:'auth',token:pair.token});if(ready)await wait(e=>e.type==='ready');
  return {ws,events,frames,send,wait};
}
function directUtterance(seed,n,user,assistant,finish=true){
  seed.send(asr+'started',{item_id:'direct-i'+n});
  seed.send(asr+'completed',{item_id:'direct-i'+n,transcript:user});
  seed.send('response.output_text.done',{question_id:'q'+n,response_id:'r'+n,text:assistant});
  seed.output('started',n);seed.output('delta',n,{delta:sample(3000,1920)});
  if(finish)seed.output('done',n);
}
async function assertReleased(seed,port,minClose=2){
  await until(()=>seed.sessions.every(({socket})=>socket.readyState===3));
  assert.ok(seed.events('session.close').length>=minClose);
  // Prove the old port is no longer held without connecting to anything.
  const probe=createServer();
  try{probe.listen(port,'127.0.0.1');await once(probe,'listening');}
  finally{await new Promise(resolve=>probe.close(()=>resolve()));}
}
async function directFlow(base,seed,assertSaved){
  const {state,act,pairing,wait}=directApi(base);
  const initial=await wait(v=>v.phase==='direct');
  assert.deepEqual(initial.actions,['directStart']);assert.equal(initial.direct.phase,'idle');
  assert.equal(initial.direct.persona.name,'小潮');assert.equal(initial.direct.hasRemote,true);
  safe(initial,seed.key,directOrigin,'本次测试语气温和','测试月亮话题');
  assert.equal((await pairing()).status,409);
  assert.equal((await pairing({headers:{}})).status,400);
  assert.equal((await pairing({body:'x'})).status,400);
  assert.equal(await chunkedPairing(base),400);
  assert.ok([404,405].includes((await pairing({method:'GET'})).status));
  assert.equal((await fetch(base+'diagnose',{method:'POST'})).status,409);
  for(const action of ['dial','voiceStart','deskDrill','deskStop'])assert.equal((await act(action,initial.revision)).status,409);
  assert.equal((await act('directStart',initial.revision,{delivery:{...initial.direct.delivery,extra:'invalid'}})).status,400);
  assert.equal(seed.sessions.length,0);
  const start=await act('directStart',initial.revision,{delivery:{...initial.direct.delivery,speed:-6}});
  assert.equal(start.status,200);const starting=await start.json();
  const running=await wait(v=>v.direct?.phase==='running');
  assert.equal(running.direct.activeDelivery.speed,-6);
  assert.equal((await act('directStart',initial.revision)).status,409);
  const res=await pairing();assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'no-store');
  const pair=await res.json();assert.deepEqual(Object.keys(pair).sort(),['localUrl','mobileUrl','token']);
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/$/.test(pair.localUrl)&&/^[A-Za-z0-9_-]{43}$/.test(pair.token));
  assert.equal(pair.mobileUrl,directOrigin+'/');safe([starting,running],pair.token,pair.localUrl,seed.key,directOrigin);
  assert.equal(seed.sessions.length,0);
  const a=await directClient(pair);a.send({type:'start',eotMode:'client',bargeIn:true});await a.wait(e=>e.kind==='ready');
  const first=seed.events('session.create')[0];assert.ok(first.session.instructions.includes('测试月亮话题')&&first.session.instructions.includes('测试网页聊天'));
  assert.equal(first.session.audio.output.speed,-6);safe(confirmedUser,seed.key,pair.token);
  a.ws.send(Buffer.alloc(640,1));await until(()=>seed.events('input_audio_buffer.append').length>0);
  directUtterance(seed,1,confirmedUser,confirmedAnswer);
  const spoken=await a.wait(e=>e.kind==='speaking');await a.wait(e=>e.kind==='listening'&&e.turnId===spoken.turnId);
  await until(()=>a.frames.length>0);
  assert.equal(a.frames[0].readUInt32LE(0),spoken.turnId);
  assert.equal((await state()).direct.persona.saved,0);
  a.send({type:'played',turnId:spoken.turnId});a.send({type:'played',turnId:spoken.turnId});
  const saved=await wait(v=>v.direct?.persona.saved===1&&v.direct.persona.shared===1);
  safe([saved,a.events],confirmedUser,confirmedAnswer,pair.token,seed.key,directOrigin);
  await assertSaved(false);
  directUtterance(seed,2,interruptedUser,interruptedAnswer,false);
  const cut=await a.wait(e=>e.kind==='speaking'&&e.turnId>spoken.turnId);
  a.send({type:'interrupt',source:'manual'});
  await until(()=>seed.events('response.cancel').length===1);
  seed.send('response.canceled',{response_id:'r2'});seed.output('done',2);
  await a.wait(e=>e.kind==='clear'&&e.turnId>cut.turnId);
  a.send({type:'played',turnId:cut.turnId});a.send({type:'stop'});
  assert.equal((await a.wait(e=>e.type==='ended')).closed,true);
  await assertSaved(true);
  await wait(v=>v.direct?.phase==='running');
  assert.equal((await state()).direct.persona.saved,1);
  const nextPair=await (await pairing()).json(),b=await directClient(nextPair);
  b.send({type:'start'});await b.wait(e=>e.kind==='ready');
  const second=seed.events('session.create')[1].session.instructions;
  for(const previous of ['测试月亮话题','测试网页聊天'])assert.ok(second.includes(previous));
  assert.ok(second.includes(confirmedUser)&&second.includes(confirmedAnswer)&&
    !second.includes(interruptedUser)&&!second.includes(interruptedAnswer));
  const latest=await state();assert.equal(latest.direct.persona.calls,1);
  safe(latest,confirmedUser,confirmedAnswer,nextPair.token,seed.key);
  // Intentionally leave the second call active for plugin-disable cleanup.
  return Number(new URL(pair.localUrl).port);
}

test('真实隔离宿主拒绝直连与 QQ/手动模式混用，缺少测试密钥时锁定', {timeout:24000}, async t=>{
  const binding={enabled:true,selfId:'10000001',peerId:'10000002',sessionId:'demo-session',personaId:'demo-persona'};
  for(const extra of [{binding},{manual:deskConfig()}]){
    await withHost(t,{direct:directConfig(),...extra},async base=>{
      const api=directApi(base);assert.equal((await api.state()).phase,'locked');assert.equal((await api.pairing()).status,409);
    });
  }
  const seed=await fakeSeed(t);
  await withHost(t,{direct:directConfig(),seed,noKey:true},async base=>{
    assert.equal((await directApi(base).state()).phase,'locked');assert.equal(seed.sessions.length,0);
  });
});
test('真实隔离宿主直连配对、完整播放记忆和私有跨次恢复，停用等待关闭并释放端口', {timeout:30000}, async t=>{
  const seed=await fakeSeed(t),bridge={direct:directConfig(),seed,fixtures:directRows()};let port;
  bridge.afterStop=()=>assertReleased(seed,port);
  await withHost(t,bridge,async (base,memory)=>{
    port=await directFlow(base,seed,async ended=>{
      const experiences=(await memory.engine.state('demo-session')).records.filter(row=>row.source==='whale-call');
      assert.equal(experiences.length,1);
      assert.ok(experiences[0].text.includes(confirmedUser)&&experiences[0].text.includes('浏览器完整播放'));
      const hits=await memory.engine.search('demo-session','刚刚电话里聊了什么',{manual:true});
      assert.ok(hits.items.some(item=>item.id===experiences[0].id));
      const rows=await memory.readSession('demo-session'),recaps=rows.filter(row=>row.type==='plugin_context');
      assert.equal(rows.length,bridge.fixtures.length+Number(ended));assert.equal(recaps.length,Number(ended));
      if(ended){
        const [row]=recaps;
        assert.equal(row.owner,'whale-call');assert.equal(row.author,'plugin');assert.equal(row.persona_id,'demo-persona');
        assert.ok(row.text.includes(confirmedUser)&&row.text.includes(confirmedAnswer));
        assert.ok(!row.text.includes(interruptedUser)&&!row.text.includes(interruptedAnswer));
      }
    });
  });
});

// An executable publish-copy entrypoint fixture even when the external host
// source is unavailable. It is not a substitute for the real MemoryEngine
// tests above: all context/config/memory dependencies below are in-memory.
async function withMockDirectHost(t,settings,verify){
  const {plugin,data}=await disposablePackage(t);
  if(settings.seed)await seedFixture(data,settings.seed,settings.noKey,settings.freshSetup);
  const abort=new AbortController(),routes=new Map(),cleanups=[],docs=new Map(),experiences=[],tools=new Map();
  const configs={'direct.json':settings.direct,'call.json':settings.binding,'manual.json':settings.manual,
    'realtime.json':settings.seed&&!settings.freshSetup?{enabled:true,provider:'seeduplex'}:null};
  const ctx={signal:abort.signal,
    config:{read:async name=>configs[name]??null,save:async(name,value)=>{
      if(!settings.freshSetup)throw Error('unexpected config write');
      if(!['direct.json','realtime.json'].includes(name))throw Error('unexpected fixture config file');
      await writeFile(join(data,name),JSON.stringify(value));configs[name]=value;
    }},
    tools:{registerTransient:tool=>{assert.ok(!tools.has(tool.name));tools.set(tool.name,tool);
      return ()=>{if(tools.get(tool.name)===tool)tools.delete(tool.name);};}},
    effect:setup=>{const cleanup=setup();cleanups.push(cleanup);return cleanup;},
    personas:{list:()=>[{id:'demo-persona',name:'小潮'},...(settings.multiPersona?[{id:'demo-persona-b',name:'小汐'}]:[])]},
    sessions:{list:async()=>[{id:'demo-session'},...(settings.multiPersona?[{id:'demo-session-b',name:'合成会话乙'}]:[])],
      context:async(id,persona)=>({id,persona:persona==='demo-persona-b'?'小汐':'小潮',policy:{history_enabled:true,history_scope:'session'},available_messages:8})},
    memory:{
      readSession:async()=>settings.fixtures??[],
      readDocument:async(id,key)=>docs.get(id+'|'+key)??{revision:null,data:null},
      saveDocument:async(id,{key,revision,data})=>{
        const scope=id+'|'+key;
        assert.equal(revision,docs.get(scope)?.revision??null);
        const next={revision:String(Number(revision)+1),data};docs.set(scope,next);return next;
      },
      recordExperience:async(id,record)=>experiences.push({id,record}),
    },
    web:{api:(path,handler)=>routes.set(path,handler),page:(path,handler)=>routes.set(path,handler)}
  };
  const server=createServer((req,res)=>{
    const handler=routes.get(req.url);
    if(!handler){res.writeHead(404).end();return;}
    Promise.resolve(handler(req,res,{signal:abort.signal})).catch(()=>{if(!res.writableEnded)res.writeHead(500).end();});
  });
  try{
    const {apply}=await import(pathToFileURL(join(plugin,'index.ts')).href);
    await apply(ctx);
    for(let attempt=0;;attempt++){
      server.listen(randomInt(49152,65536),'127.0.0.1');
      try{await once(server,'listening');break;}
      catch(error){if(attempt>=9||!['EADDRINUSE','EACCES'].includes(error.code))throw error;}
    }
    const base='http://127.0.0.1:'+server.address().port+'/plugins/whale-call/';
    await verify(base,{docs,experiences},{data,tools});
  }finally{
    abort.abort();
    await Promise.all(cleanups.map(fn=>fn()));assert.equal(tools.size,0);
    await new Promise(resolve=>{server.close(()=>resolve());server.closeAllConnections();});
  }
}
nodeTest('发布副本入口 mock Context：直连与其他模式互斥、缺少 dummy key 时锁定',async t=>{
  const binding={enabled:true,selfId:'10000001',peerId:'10000002',sessionId:'demo-session',personaId:'demo-persona'};
  for(const extra of [{binding},{manual:deskConfig()}]){
    await withMockDirectHost(t,{direct:directConfig(),...extra},async base=>{
      const api=directApi(base);assert.equal((await api.state()).phase,'locked');assert.equal((await api.pairing()).status,409);
    });
  }
  const seed=await fakeSeed(t);
  await withMockDirectHost(t,{direct:directConfig(),seed,noKey:true},async base=>{
    assert.equal((await directApi(base).state()).phase,'locked');assert.equal(seed.sessions.length,0);
  });
});
nodeTest('发布副本入口 mock Context：实际环回配对、记忆文档、确认回执和停用关闭',async t=>{
  const seed=await fakeSeed(t);let port;
  await withMockDirectHost(t,{direct:directConfig(),seed,fixtures:directRows()},async (base,memory)=>{
    const html=await (await fetch(base+'settings')).text();
    assert.match(html,/id="direct"/);assert.match(html,/src="data:image\/png;base64,iVBOR/);
    assert.doesNotMatch(html,/\{\{whaleIcon\}\}/);
    const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length,1);new Script(scripts[0][1]);
    for(const id of ['directStart','directStop','directInfoConsent','directPaidConsent','directConfirm',
      'directOpen','directOpenMobile','directChatInvite','setupAllowChatInvite','directCopyCode','directCopyMobile','directMemoryStats','directResultTiming','directWebSearch','directMusic','directExpressiveness','directAudit',
      'directMusicHint','setupBox','setupSummary','setupFields','setupPersona','setupSession','setupVoiceKey',
      'setupVoiceKeyState','setupClearVoiceWrap','setupClearVoiceKey','setupVoicePreset','setupVoiceId','setupTts3',
      'setupSpeed','setupSpeedValue','setupLoudness','setupLoudnessValue','setupNormalize','setupWebSearch','setupWebSearchType','setupStrictAudit','setupExpressiveness',
      'setupWebSearchKey','setupWebSearchKeyState','setupClearSearchWrap','setupClearWebSearchKey','setupMusic','setupMusicNote',
      'setupStyle','setupBackground','setupRecentPairs','setupRememberCalls','setupShareWithChat','setupPort','setupMaxSeconds',
      'setupEot','setupBargeIn','setupKeepBg','directKeepBg','setupPublicOrigin','setupSave','setupDisable','setupReload','setupFeedback',
      'setupBindings','setupProfileHint','setupVoiceLib','setupVoiceList','setupNewVoiceLabel','setupNewVoiceId',
      'setupNewVoiceTts3','setupAddVoice','setupBulkVoices','setupBulkTts3','setupImportVoices','setupVoiceLibMsg']){
      assert.equal(html.split('id="'+id+'"').length,2);
    }
    port=await directFlow(base,seed,async()=>{
      assert.equal(memory.docs.size,1);assert.equal(memory.experiences.length,1);
      const [key,doc]=[...memory.docs.entries()][0];
      assert.ok(/^demo-session\|direct_calls_[a-f0-9]{48}$/.test(key));
      assert.equal(doc.data.notes.length,1);assert.ok(doc.data.notes[0].user===confirmedUser);
      assert.deepEqual(memory.experiences[0].record.origin,{platform:'鲸语直连',action:'浏览器完整播放'});
    });
  });
  await assertReleased(seed,port);
});

const setupOrigin='https://setup.fixture.invalid:8443',setupStyle='合成设置风格',setupBackground='合成设置背景';
const setupApi=base=>{
  const post=(path,body)=>fetch(base+path,{method:'POST',headers:{'X-Whale-Call':'control',
    ...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const view=async()=>{const res=await post('setup-view');assert.equal(res.status,200);return res.json();};
  return {post,view,save:body=>post('setup-save',body)};
};
const setupPayload=(revision,patch={})=>({revision,enabled:true,personaId:'demo-persona',sessionId:'demo-session',
  port:0,maxSeconds:60,publicOrigin:setupOrigin,style:setupStyle,background:setupBackground,
  recentPairs:0,rememberCalls:false,shareWithChat:false,eotMode:'client',bargeIn:true,
  voice:'zh_female_vv_jupiter_bigtts',ttsModel:'',
  delivery:{tone:'configured',speed:0,loudness:0,normalize:false,interruption:'instant'},
  enableMusic:true,webSearch:{enabled:true,type:'web_custom_api'},...patch});
async function assertFeatureCall(base,seed,search,{audit,prompt}){
  const api=directApi(base),pairResponse=await api.pairing();
  assert.equal(pairResponse.status,200);const pair=await pairResponse.json();
  const c=await directClient(pair);
  const ready=await c.wait(m=>m.type==='ready');assert.equal(ready.personaName,'小潮');
  c.send({type:'start'});await c.wait(m=>m.kind==='ready');
  const packet=seed.events('session.create').at(-1),extra=packet.extension.dialog.extra;
  assert.equal(extra.enable_music,true);assert.equal(extra.enable_volc_websearch,true);
  assert.equal(extra.strict_audit,audit);assert.match(packet.session.instructions,prompt);
  assert.equal(extra.volc_websearch_type,'web_custom_api');assert.ok(extra.volc_websearch_api_key===search);
  assert.ok(seed.sessions.at(-1).authorized);
  safe([await api.state(),c.events],seed.key,search,pair.token,setupOrigin);
  c.send({type:'stop'});assert.equal((await c.wait(m=>m.type==='ended')).closed,true);
  await api.wait(v=>v.direct?.phase==='running');
  return pair;
}
async function setupRoundtrip(base,seed,fixture){
  const api=setupApi(base),direct=directApi(base),search=randomUUID();
  assert.equal((await direct.state()).phase,'disabled');
  const initial=await api.view();
  assert.equal(initial.available,true);assert.equal(initial.hasVoiceKey,false);assert.equal(initial.hasWebSearchKey,false);
  assert.ok(initial.personas.some(p=>p.name==='小潮')&&initial.sessions.some(s=>s.id==='demo-session'));
  const first=await api.save(setupPayload(initial.revision,{voiceKey:seed.key,webSearchKey:search}));
  assert.equal(first.status,200);const result=await first.json();
  assert.equal(result.state.phase,'direct');assert.equal(result.state.direct.features.musicEffective,true);
  assert.equal(result.state.direct.features.webSearchEnabled,true);safe(result,seed.key,search);
  assert.equal((await direct.act('directStart',result.state.revision)).status,200);
  await direct.wait(v=>v.direct?.phase==='running');await assertFeatureCall(base,seed,search,{audit:true,prompt:/语气表现力：自然有情绪起伏/});
  const active=await direct.state();assert.equal((await direct.act('directStop',active.revision)).status,200);
  await direct.wait(v=>v.direct?.phase==='idle');
  const second=await api.save(setupPayload(result.setup.revision,{voice:'S_test_clone',ttsModel:'doubao-seed-tts-3.0'}));
  assert.equal(second.status,200);const next=await second.json();
  assert.equal(next.state.direct.features.musicEffective,false);assert.equal(next.state.direct.features.voiceKind,'tts3');
  assert.ok(next.setup.hasVoiceKey&&next.setup.hasWebSearchKey);
  assert.ok(await readFile(join(fixture.data,'realtime.key'),'utf8')===seed.key);
  assert.ok(await readFile(join(fixture.data,'websearch.key'),'utf8')===search);
  safe(next,seed.key,search);
}
nodeTest('发布副本 mock Context：新装设置保存、可选能力和复刻守卫闭环',async t=>{
  const seed=await fakeSeed(t);
  await withMockDirectHost(t,{seed,freshSetup:true},(base,_memory,fixture)=>setupRoundtrip(base,seed,fixture));
});
test('真实隔离宿主：新装设置保存、可选能力和复刻守卫闭环',{timeout:30000},async t=>{
  const seed=await fakeSeed(t);
  await withHost(t,{seed,freshSetup:true},(base,_memory,fixture)=>setupRoundtrip(base,seed,fixture));
});

async function setupBrowserRoundtrip(base,seed,fixture,chromium,toolBridgeAvailable=true){
  const browser=await safeChrome(chromium),search=randomUUID();
  let step='fresh setup';
  try{
    const page=await browser.newPage({viewport:{width:320,height:720},serviceWorkers:'block'}),errors=[];
    page.setDefaultTimeout(8500);
    page.on('pageerror',()=>errors.push(1));page.on('console',msg=>{
      if(msg.type()==='error'&&!(step==='stale revision and disable'&&/Failed to load resource.*409/.test(msg.text())))errors.push(1);
    });
    let views=0;
    await page.route('**/*',route=>{
      const url=route.request().url();
      if(url===base+'setup-view')views++;
      return url.startsWith(base)?route.continue():route.abort();
    });
    await page.goto(base+'settings');
    await page.locator('#setupVoiceId').waitFor({state:'visible'});
    await page.waitForFunction(()=>document.getElementById('setupPersona').options.length>0);
    assert.equal(views,1);assert.equal(await page.locator('#setupPersona').inputValue(),'demo-persona');
    assert.equal(await page.locator('#setupSession').inputValue(),'demo-session');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.equal(await page.locator('#setupVoiceKey').getAttribute('type'),'password');
    assert.equal(await page.locator('#setupWebSearchKey').getAttribute('type'),'password');
    assert.equal(await page.locator('#setupStrictAudit').inputValue(),'true');
    assert.equal(await page.locator('#setupExpressiveness').inputValue(),'natural');
    assert.equal(await page.locator('#setupAllowChatInvite').isChecked(),false);
    assert.equal(await page.locator('#setupToolBridge').inputValue(),'off');
    const links=await page.locator('.setupLinks a').evaluateAll(a=>a.map(e=>[e.href,e.target,e.rel]));
    assert.equal(links.length,13);assert.equal(new Set(links.map(e=>e[0])).size,13);
    for(const [href,target,rel] of links){assert.equal(target,'_blank');assert.equal(rel,'noopener noreferrer');
      assert.ok(['console.volcengine.com','docs.volcengine.com','tailscale.com','login.tailscale.com','developers.cloudflare.com'].includes(new URL(href).hostname));}
    await page.locator('#setupRemoteGuide summary').click();
    for(const width of [360,320]){await page.setViewportSize({width,height:720});
      for(const [port,expected] of [['65535',65535],['1023',6130],['0',6130],['65536',6130]]){
        await page.fill('#setupPort',port);
        assert.equal(await page.locator('#setupCmdServe').textContent(),'tailscale serve --bg http://127.0.0.1:'+expected);
        assert.equal(await page.locator('#setupCmdFunnel').textContent(),'tailscale funnel --bg '+expected);
        assert.equal(await page.locator('#setupCmdCf').textContent(),'cloudflared tunnel --url http://127.0.0.1:'+expected);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      }
    }
    await page.selectOption('#setupToolBridge','full');
    step='save official voice';
    await page.check('#setupAllowChatInvite');
    await page.selectOption('#setupStrictAudit','false');await page.selectOption('#setupExpressiveness','vivid');
    await page.fill('#setupVoiceKey',seed.key);
    await page.selectOption('#setupVoicePreset','zh_female_vv_jupiter_bigtts');
    await page.check('#setupWebSearch');await page.selectOption('#setupWebSearchType','web_custom_api');
    await page.fill('#setupWebSearchKey',search);await page.check('#setupMusic');
    await page.fill('#setupPort','0');await page.fill('#setupPublicOrigin',setupOrigin);
    await page.fill('#setupStyle',setupStyle);await page.fill('#setupBackground',setupBackground);
    await page.click('#setupSave');await page.locator('#direct').waitFor({state:'visible'});
    await page.waitForFunction(()=>document.getElementById('directMusic').textContent==='已开启');
    assert.equal(await page.locator('#directWebSearch').innerText(),'已开启（Custom）');
    assert.equal(await page.locator('#directExpressiveness').innerText(),'丰富起伏');
    assert.equal(await page.locator('#directAudit').innerText(),'普通审核');
    assert.equal(await page.locator('#directChatInvite').innerText(),'已启用');
    assert.match(await page.locator('#directToolBridge').innerText(),toolBridgeAvailable?/全部插件.*已开启/:/全部插件.*不支持/);
    assert.equal(await page.locator('#setupToolBridge').inputValue(),'off');
    assert.equal(await page.locator('#setupRemoteGuide').evaluate(e=>e.open),false);
    assert.equal(await page.locator('#setupAllowChatInvite').isChecked(),false);
    assert.equal(await page.locator('#setupExpressiveness').inputValue(),'natural');
    assert.equal(await page.locator('#setupStrictAudit').inputValue(),'true');
    assert.equal(await page.locator('#directMusic').innerText(),'已开启');
    assert.equal(await page.locator('#setupBox').evaluate(e=>e.open),false);
    assert.equal(await page.locator('#setupVoiceKey').inputValue(),'');
    assert.equal(await page.locator('#setupWebSearchKey').inputValue(),'');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    safe(await page.content(),seed.key,search,setupOrigin,setupStyle,setupBackground,'demo-persona','demo-session');
    await delay(850);assert.equal(views,1);
    step='start and busy';
    await page.click('#directStart');await page.check('#directInfoConsent');await page.check('#directPaidConsent');
    assert.match(await page.locator('#directConsentText').innerText(),/额外的搜索 API 费用/);
    assert.match(await page.locator('#directConsentText').innerText(),toolBridgeAvailable?/本次已开启通话插件调用（全部插件权限）/: /不支持临时任务接口/);
    await page.click('#directConfirm');await page.getByText('直连服务就绪',{exact:true}).waitFor();
    step='open mobile from loopback';
    assert.ok(await page.locator('#directOpenMobile').isVisible());
    const pairing=await (await directApi(base).pairing()).json();
    await page.evaluate(()=>{window.__mobileOpened=false;window.open=(target,tab,features)=>{
      window.__mobileOpened=typeof target==='string'&&target.startsWith('https://')&&/#token=[A-Za-z0-9_-]{43}$/.test(target)&&tab==='_blank'&&features==='noopener,noreferrer';return null;
    };});
    await page.click('#directOpenMobile');await page.waitForFunction(()=>window.__mobileOpened===true);
    safe(await page.content(),pairing.token,setupOrigin);
    step='open mobile from remote console';
    const remote=await browser.newPage({viewport:{width:320,height:720},serviceWorkers:'block'});
    const consoleBase='http://setup-controller.fixture.invalid/plugins/whale-call/';
    try{
      await remote.route('**/*',async route=>{
        const url=route.request().url();
        if(url.startsWith(consoleBase))return route.fulfill({response:await route.fetch({url:base+url.slice(consoleBase.length)})});
        if(new URL(url).origin===setupOrigin)return route.fulfill({contentType:'text/plain',body:'synthetic mobile page'});
        return route.abort();
      });
      await remote.goto(consoleBase+'settings');await remote.locator('#directOpenMobile').waitFor();
      await remote.click('#directOpenMobile');await remote.waitForURL(u=>u.origin===setupOrigin);
      assert.ok(await remote.evaluate(token=>location.hash==='#token='+token,pairing.token));
    }finally{await remote.close();}
    step='running settings lock';
    await page.click('#setupSummary');await page.waitForFunction(()=>document.getElementById('setupPersona').options.length>0);
    // Fieldset's native disabled property is authoritative; Playwright's
    // isDisabled() recognises the disabled descendant controls instead.
    assert.ok(await page.locator('#setupFields').evaluate(e=>e.disabled)&&await page.locator('#setupPersona').isDisabled()&&
      await page.locator('#setupSave').isDisabled()&&await page.locator('#setupDisable').isDisabled());
    assert.match(await page.locator('#setupLock').innerText(),/请先停止服务/);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.equal(await page.locator('#setupExpressiveness').inputValue(),'vivid');
    assert.equal(await page.locator('#setupStrictAudit').inputValue(),'false');
    assert.equal(await page.locator('#setupAllowChatInvite').isChecked(),true);
    assert.equal(await page.locator('#setupToolBridge').inputValue(),'full');
    step='running settings scrub';
    await page.click('#setupSummary');
    await page.waitForFunction(()=>document.getElementById('setupPersona').options.length===0);
    safe(await page.content(),seed.key,search,setupOrigin,setupStyle,setupBackground,'demo-persona','demo-session');
    assert.equal(await page.locator('#setupExpressiveness').inputValue(),'natural');
    assert.equal(await page.locator('#setupStrictAudit').inputValue(),'true');
    assert.equal(await page.locator('#setupAllowChatInvite').isChecked(),false);
    step='loopback feature call';
    await assertFeatureCall(base,seed,search,{audit:false,prompt:/语气表现力：情感充沛、语调起伏明显/});
    await page.click('#directStop');await page.getByText('等待启动',{exact:true}).waitFor();
    step='switch clone';
    await page.click('#setupSummary');await page.waitForFunction(()=>document.getElementById('setupPersona').options.length>0);
    assert.match(await page.locator('#setupVoiceKeyState').innerText(),/已保存/);
    assert.match(await page.locator('#setupWebSearchKeyState').innerText(),/已保存/);
    assert.equal(await page.locator('#setupAllowChatInvite').isChecked(),true);
    await page.uncheck('#setupAllowChatInvite');
    await page.fill('#setupVoiceId','S_test_clone');assert.equal(await page.locator('#setupVoicePreset').inputValue(),'custom');
    await page.check('#setupTts3');assert.match(await page.locator('#setupMusicNote').innerText(),/自动跳过/);
    await page.check('#setupRememberCalls');await page.check('#setupShareWithChat');await page.uncheck('#setupRememberCalls');
    assert.ok(await page.locator('#setupShareWithChat').isDisabled());assert.equal(await page.locator('#setupShareWithChat').isChecked(),false);
    await page.click('#setupSave');
    await page.waitForFunction(()=>document.getElementById('directMusic').textContent.includes('复刻/TTS3 自动跳过'));
    assert.equal(await page.locator('#directChatInvite').innerText(),'已关闭');
    assert.equal(await page.locator('#setupBox').evaluate(e=>e.open),false);
    assert.ok(await readFile(join(fixture.data,'realtime.key'),'utf8')===seed.key);
    assert.ok(await readFile(join(fixture.data,'websearch.key'),'utf8')===search);
    await page.click('#directDeliveryTitle');await page.selectOption('#directToneChoice','yunzhou');
    assert.match(await page.locator('#directMusicHint').innerText(),/支持启用唱歌/);
    await page.selectOption('#directToneChoice','configured');
    assert.match(await page.locator('#directMusicHint').innerText(),/自动跳过唱歌/);
    safe(await page.content(),seed.key,search,setupOrigin,setupStyle,setupBackground,'demo-persona','demo-session');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    step='stale revision and disable';
    await page.click('#setupSummary');await page.waitForFunction(()=>document.getElementById('setupPersona').options.length>0);
    const latest=await setupApi(base).view();
    const changed=await setupApi(base).save(setupPayload(latest.revision,{voice:'S_test_clone',ttsModel:'doubao-seed-tts-3.0'}));
    assert.equal(changed.status,200);
    await page.click('#setupSave');await page.getByText('配置状态已变化，请刷新后再保存。',{exact:true}).waitFor();
    await page.click('#setupDisable');await page.getByText('已停用浏览器直连。',{exact:true}).first().waitFor();
    assert.equal(await page.locator('#setupBox').evaluate(e=>e.open),true);
    assert.ok(await page.locator('#direct').isHidden());
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.equal(errors.length,0);
  }catch(error){
    const line=String(error?.stack??'').match(/tests\/host\.integration\.mjs:(\d+):\d+/)?.[1];
    throw Error('headless setup fixture failed: '+step+(line?' at fixture line '+line:''));
  }
  finally{await browser.close();}
}
test('可选 Chrome 320px 商店全流程配置、延迟读取、能力徽章、忙碌锁与停用',
  {timeout:45000,skip:!process.env.WHALECALL_PLAYWRIGHT?'preinstalled Playwright unavailable':false},async t=>{
    const seed=await fakeSeed(t),{chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
    await withHost(t,{seed,freshSetup:true},(base,_memory,fixture)=>setupBrowserRoundtrip(base,seed,fixture,chromium,true));
  });
nodeTest('可选 Chrome 320px 商店全流程（独立 mock Context）',
  {timeout:45000,skip:!process.env.WHALECALL_PLAYWRIGHT?'preinstalled Playwright unavailable':false},async t=>{
    const seed=await fakeSeed(t),{chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
    await withMockDirectHost(t,{seed,freshSetup:true},(base,_memory,fixture)=>setupBrowserRoundtrip(base,seed,fixture,chromium,false));
  });

async function multiVoiceBrowserFlow(base,seed,fixture,chromium){
  const browser=await safeChrome(chromium),a='S_fixture_library_a',b='fixture_library_b';
  const secretMarkers=[seed.key,a,b,'复刻甲','音色乙','风格甲','风格乙','背景甲','背景乙','demo-persona','demo-session'];
  let step='initial library';
  try{
    const page=await browser.newPage({viewport:{width:320,height:720},serviceWorkers:'block'}),errors=[];
    page.setDefaultTimeout(8500);page.on('pageerror',()=>errors.push(1));
    let saves=0;
    await page.route('**/*',route=>{
      const url=route.request().url();if(url===base+'setup-save')saves++;
      return url.startsWith(base)?route.continue():route.abort();
    });
    await page.goto(base+'settings');
    await page.waitForFunction(()=>document.getElementById('setupPersona').options.length===2);
    assert.ok(await page.evaluate(()=>{
      const original=setupData;
      populateSetup({...original,direct:{...original.direct,personaId:'fixture-unavailable',expressiveness:'vivid',style:'旧风格',background:'旧背景'}});
      const cleared=setupValue('setupStyle')===''&&setupValue('setupBackground')===''&&setupValue('setupExpressiveness')==='natural';
      populateSetup({...original,direct:{...original.direct,personaId:'',expressiveness:'vivid',
        profiles:{'demo-persona':{voice:original.realtime.voice,style:'',background:''}}}});
      const legacy=setupValue('setupExpressiveness')==='natural';
      populateSetup(original);setupControls();return cleared&&legacy;
    }));
    await page.fill('#setupVoiceKey',seed.key);await page.fill('#setupPort','0');await page.check('#setupMusic');
    await page.locator('#setupVoiceLib summary').click();
    await page.fill('#setupBulkVoices','复刻甲，'+a+'，tts3\n音色乙\t'+b+'\n重复项|'+a);
    await page.click('#setupImportVoices');
    assert.match(await page.locator('#setupVoiceLibMsg').innerText(),/已导入 2 个，跳过 1 条/);
    assert.equal(await page.locator('#setupVoiceList .setupListItem').count(),2);
    assert.equal(await page.locator('#setupVoicePreset optgroup').count(),2);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    // The standalone quick add and deletion do not remove or change bindings.
    await page.fill('#setupNewVoiceLabel','临时音色');await page.fill('#setupNewVoiceId','fixture_temporary');
    await page.click('#setupAddVoice');assert.equal(await page.locator('#setupVoiceList .setupListItem').count(),3);
    await page.locator('#setupVoiceList .setupListItem').filter({hasText:'临时音色'}).getByText('删除',{exact:true}).click();
    assert.equal(await page.locator('#setupVoiceList .setupListItem').count(),2);
    step='switch unsaved profiles';
    await page.selectOption('#setupVoicePreset',a);assert.equal(await page.locator('#setupVoiceId').inputValue(),a);
    assert.equal(await page.locator('#setupTts3').isChecked(),true);
    await page.selectOption('#setupExpressiveness','vivid');
    await page.fill('#setupStyle','风格甲');await page.fill('#setupBackground','背景甲');
    await page.selectOption('#setupSession','demo-session');
    await page.selectOption('#setupPersona','demo-persona-b');
    assert.match(await page.locator('#setupProfileHint').innerText(),/尚未单独绑定/);
    assert.equal(await page.locator('#setupStyle').inputValue(),'');
    await page.selectOption('#setupVoicePreset',b);assert.equal(await page.locator('#setupVoiceId').inputValue(),b);
    assert.equal(await page.locator('#setupTts3').isChecked(),false);
    assert.equal(await page.locator('#setupExpressiveness').inputValue(),'natural');
    await page.selectOption('#setupExpressiveness','calm');
    await page.fill('#setupStyle','风格乙');await page.fill('#setupBackground','背景乙');
    await page.selectOption('#setupSession','demo-session-b');
    await page.locator('#setupBindings .setupListItem').filter({hasText:'小潮'}).getByText('切到此人格',{exact:true}).click();
    assert.equal(await page.locator('#setupPersona').inputValue(),'demo-persona');
    assert.equal(await page.locator('#setupVoiceId').inputValue(),a);
    assert.equal(await page.locator('#setupTts3').isChecked(),true);
    assert.equal(await page.locator('#setupExpressiveness').inputValue(),'vivid');
    assert.equal(await page.locator('#setupStyle').inputValue(),'风格甲');
    assert.equal(await page.locator('#setupBackground').inputValue(),'背景甲');
    assert.equal(await page.locator('#setupSession').inputValue(),'demo-session');
    assert.equal(await page.locator('#setupBindings .setupListItem').count(),2);
    step='save both bindings';
    await page.click('#setupSave');await page.locator('#direct').waitFor({state:'visible'});
    await page.waitForFunction(()=>document.getElementById('directMusic').textContent.includes('复刻/TTS3 自动跳过'));
    assert.equal(await page.locator('#setupBox').evaluate(e=>e.open),false);
    assert.equal(await page.locator('#setupVoiceKey').inputValue(),'');
    assert.equal(await page.locator('#setupVoiceList .setupListItem').count(),0);
    assert.equal(await page.locator('#setupBindings .setupListItem').count(),0);
    safe(await page.content(),...secretMarkers);
    const api=setupApi(base),initial=await api.view();
    assert.equal(initial.realtime.customVoices.length,2);
    assert.ok(initial.direct.profiles['demo-persona'].voice===a&&initial.direct.profiles['demo-persona-b'].voice===b);
    assert.equal(initial.direct.profiles['demo-persona-b'].sessionId,'demo-session-b');
    assert.ok(await readFile(join(fixture.data,'realtime.key'),'utf8')===seed.key);
    step='oversize preflight without draft loss';
    await page.click('#setupSummary');await page.waitForFunction(()=>document.getElementById('setupPersona').options.length===2);
    // Synthetic maximal stored drafts exercise the same submit handler.
    // The oversized payload must never leave the browser or erase edits.
    await page.evaluate(()=>{
      for(let i=0;i<22;i++)draftProfiles['fixture-long-'+i]={voice:'fixture_voice',style:'海'.repeat(480),background:'风'.repeat(480)};
      draftProfiles['demo-persona-b']={...draftProfiles['demo-persona-b'],style:'海'.repeat(480),background:'风'.repeat(480)};
      renderBindings();
    });
    const before=saves;
    await page.click('#setupSave');
    await page.getByText(/配置总大小超过 64 KiB/).waitFor();
    assert.equal(saves,before);assert.equal(await page.evaluate(()=>Object.keys(draftProfiles).length),24);
    assert.equal(await page.locator('#setupVoiceId').inputValue(),a);
    await page.click('#setupReload');await page.waitForFunction(()=>document.querySelectorAll('#setupBindings .setupListItem').length===2);
    step='switch persisted profile';
    await page.selectOption('#setupPersona','demo-persona-b');
    assert.equal(await page.locator('#setupVoiceId').inputValue(),b);
    assert.equal(await page.locator('#setupTts3').isChecked(),false);
    assert.equal(await page.locator('#setupExpressiveness').inputValue(),'calm');
    // Merely changing expressiveness must dirty a restored, otherwise untouched binding.
    await page.selectOption('#setupExpressiveness','natural');await page.selectOption('#setupPersona','demo-persona');
    assert.equal(await page.locator('#setupExpressiveness').inputValue(),'vivid');
    await page.selectOption('#setupPersona','demo-persona-b');assert.equal(await page.locator('#setupExpressiveness').inputValue(),'natural');
    await page.selectOption('#setupExpressiveness','calm');
    assert.equal(await page.locator('#setupStyle').inputValue(),'风格乙');
    assert.equal(await page.locator('#setupBackground').inputValue(),'背景乙');
    assert.equal(await page.locator('#setupSession').inputValue(),'demo-session-b');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.click('#setupSave');await page.waitForFunction(()=>document.getElementById('directMusic').textContent==='已开启');
    const switched=await api.view();assert.equal(switched.direct.personaId,'demo-persona-b');
    assert.equal(switched.realtime.voice,b);assert.equal(Object.keys(switched.direct.profiles).length,2);
    safe(await page.content(),...secretMarkers);
    step='explicit removal';
    await page.click('#setupSummary');await page.waitForFunction(()=>document.querySelectorAll('#setupBindings .setupListItem').length===2);
    await page.locator('#setupBindings .setupListItem').filter({hasText:'小汐'}).getByText('移除绑定',{exact:true}).click();
    await page.selectOption('#setupPersona','demo-persona');
    assert.equal(await page.locator('#setupVoiceId').inputValue(),a);
    await page.locator('#setupVoiceLib summary').click();
    await page.locator('#setupVoiceList .setupListItem').filter({hasText:'音色乙'}).getByText('删除',{exact:true}).click();
    await page.click('#setupSave');await page.waitForFunction(()=>document.getElementById('directMusic').textContent.includes('复刻/TTS3 自动跳过'));
    const removed=await api.view();assert.equal(Object.keys(removed.direct.profiles).length,1);
    assert.ok(removed.direct.profiles['demo-persona'].voice===a&&!Object.hasOwn(removed.direct.profiles,'demo-persona-b'));
    assert.equal(removed.realtime.customVoices.length,1);assert.ok(removed.realtime.customVoices[0].id===a);
    safe(await page.content(),...secretMarkers);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.equal(errors.length,0);
    assert.equal(seed.sessions.length,0);
  }catch(error){
    const line=String(error?.stack??'').match(/tests\/host\.integration\.mjs:(\d+):\d+/)?.[1];
    throw Error('headless multi-voice fixture failed: '+step+(line?' at fixture line '+line:''));
  }finally{await browser.close();}
}
test('可选 Chrome 320px 多音色批量导入、双人格草稿与绑定保存、超限保护及移除',
  {timeout:45000,skip:!process.env.WHALECALL_PLAYWRIGHT?'preinstalled Playwright unavailable':false},async t=>{
    const seed=await fakeSeed(t),{chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
    await withHost(t,{seed,freshSetup:true,multiPersona:true},(base,_memory,fixture)=>multiVoiceBrowserFlow(base,seed,fixture,chromium));
  });
nodeTest('可选 Chrome 320px 多音色和人格绑定（独立 mock Context）',
  {timeout:45000,skip:!process.env.WHALECALL_PLAYWRIGHT?'preinstalled Playwright unavailable':false},async t=>{
    const seed=await fakeSeed(t),{chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
    await withMockDirectHost(t,{seed,freshSetup:true,multiPersona:true},(base,_memory,fixture)=>multiVoiceBrowserFlow(base,seed,fixture,chromium));
  });

test('可选 Chrome 320px 直连设置面板二次授权、启动停止且无凭据泄露',
  {timeout:30000,skip:!process.env.WHALECALL_PLAYWRIGHT?'preinstalled Playwright unavailable':false},async t=>{
    const seed=await fakeSeed(t),bridge={direct:directConfig({recentPairs:0,rememberCalls:false,shareWithChat:false}),seed};
    const {chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
    await withHost(t,bridge,async base=>{
      const browser=await safeChrome(chromium);
      try{
        const page=await browser.newPage({viewport:{width:320,height:720}}),errors=[];
        let setupViews=0;
        page.on('pageerror',()=>errors.push(1));page.on('console',msg=>{if(msg.type()==='error')errors.push(1);});
        await page.route('**/*',route=>{
          const url=route.request().url();if(url===base+'setup-view')setupViews++;
          return url.startsWith(base)?route.continue():route.abort();
        });
        await page.goto(base+'settings');await page.locator('#direct').waitFor({state:'visible'});
        assert.ok(await page.locator('#desk').isHidden()&&await page.locator('#automatic').isHidden()&&await page.locator('#diagnostics').isHidden());
        assert.equal(await page.locator('h1').innerText(),'直连语音通话');
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.equal(await page.locator('#setupBox').evaluate(e=>e.open),false);
        await delay(850);assert.equal(setupViews,0);
        safe(await page.content(),directOrigin,'demo-persona','demo-session',bridge.direct.style,bridge.direct.background);
        await page.click('#setupSummary');await page.waitForFunction(()=>document.getElementById('setupPersona').options.length>0);
        assert.equal(setupViews,1);assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.fill('#setupVoiceKey',seed.key);
        await page.click('#setupSummary');
        await page.waitForFunction(()=>document.getElementById('setupPersona').options.length===0);
        assert.equal(await page.locator('#setupVoiceKey').inputValue(),'');
        assert.equal(await page.locator('#setupPublicOrigin').inputValue(),'');
        assert.equal(await page.locator('#setupStyle').inputValue(),'');
        assert.equal(await page.locator('#setupBackground').inputValue(),'');
        safe(await page.content(),seed.key,directOrigin,'demo-persona','demo-session',bridge.direct.style,bridge.direct.background);
        await page.click('#directStart');assert.ok(await page.locator('#directConfirm').isDisabled());
        await page.check('#directInfoConsent');assert.ok(await page.locator('#directConfirm').isDisabled());
        await page.click('#directCancel');assert.equal(seed.sessions.length,0);
        await page.click('#directStart');await page.check('#directInfoConsent');await page.check('#directPaidConsent');
        await page.click('#directConfirm');await page.getByText('直连服务就绪',{exact:true}).waitFor();
        const pair=await (await directApi(base).pairing()).json();
        safe(await page.content(),pair.token,seed.key,pair.localUrl,directOrigin);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.click('#directStop');await page.getByText('等待启动',{exact:true}).waitFor();
        assert.equal(seed.sessions.length,0);assert.equal(errors.length,0);
      }catch{throw Error('headless direct host fixture failed');}
      finally{await browser.close();}
    });
  });

test('隔离宿主手动小窗拒绝混用、注入与重放，停用即撤销尚未开始的模拟窗', {timeout:15000},async t=>{
  const b={manual:deskConfig()};
  await withHost(t,b,async base=>{
    const {wait,act}=speechPanel(base);
    const first=await wait(v=>v.phase==='manual');
    assert.deepEqual(first.actions,['deskDrill','deskVoice']);
    assert.deepEqual(await b.panelEvents(),[]);
    const post=(body,headers={})=>fetch(base+'action',{method:'POST',headers,body});
    const headers={'content-type':'application/json','x-whale-call':'control'};
    assert.equal((await post(JSON.stringify({action:'deskDrill',revision:first.revision}))).status,400);
    const tooLarge=JSON.stringify({action:'deskDrill',revision:first.revision}).padEnd(513);
    assert.equal((await post(tooLarge,headers)).status,400);
    assert.equal((await fetch(base+'state',{method:'POST',body:'unexpected'})).status,400);
    for(const action of ['dial','accept','voiceStart','voiceContext','tone'])
      assert.equal((await act(action,first.revision)).status,409);
    for(const extra of [{delivery:b.manual.preset.delivery},{preset:b.manual.preset},{toolsRoot:'X:/other'}])
      assert.equal((await act('deskVoice',first.revision,extra)).status,400);
    assert.deepEqual(await b.panelEvents(),[]);
    const results=await Promise.all([1,2].map(()=>act('deskDrill',first.revision)));
    assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
    const opened=await wait(v=>v.desk?.phase==='routed');
    assert.equal((await act('deskStop',first.revision)).status,409);
    assert.deepEqual(await b.panelEvents(),['drill']);
    assert.equal((await act('deskStop',opened.revision)).status,200);
    const idle=await wait(v=>v.desk?.phase==='idle');
    assert.deepEqual(await b.panelEvents(),['drill','closed']);
    assert.equal((await act('deskVoice',idle.revision)).status,200);
    const voice=await wait(v=>v.desk?.phase==='routed' && v.desk.mode==='voice');
    assert.deepEqual(voice.actions,['deskStop']);
    for(const text of [b.manual.personaId,b.manual.preset.name,b.manual.preset.style,'stage-nine-fixture','mock-private-output'])
      assert.ok(!JSON.stringify(voice).includes(text));
    assert.deepEqual(await b.panelEvents(),['drill','closed','voice']);
    b.afterStop=async()=>assert.deepEqual(await b.panelEvents(),['drill','closed','voice','closed']);
  });
});

test('隔离宿主逐项比对人格 ID 和名称，错配不进入桌面适配器', {timeout:18000},async t=>{
  for(const wrong of ['id','name']){
    const b={manual:deskConfig()};
    if(wrong==='id') b.manual.personaId='demo-missing';
    else b.manual.preset.name='错配鱼';
    await withHost(t,b,async base=>{
      const {act,wait}=speechPanel(base);
      const first=await wait(v=>v.phase==='manual');
      assert.equal((await act('deskVoice',first.revision)).status,200);
      const mismatch=await wait(v=>v.desk?.phase==='mismatch');
      assert.deepEqual(mismatch.actions,['deskDrill','deskVoice']);
      assert.deepEqual(await b.panelEvents(),[]);
      assert.ok(!JSON.stringify(mismatch).includes(b.manual.preset.name));
    });
  }
});

test('两种模式同时启用：不轮询控制桥，不生成小窗', {timeout:10000},async t=>{
  const b=await fakeBridge(t);
  b.manual=deskConfig();
  let polls=0;
  const status=b.controller.status;
  b.controller.status=()=>{polls++;return status()};
  await withHost(t,b,async base=>{
    const {act,wait}=speechPanel(base);
    const locked=await wait(v=>v.phase==='locked');
    assert.deepEqual(locked.actions,[]);
    for (const cmd of ['deskDrill','deskVoice','dial']) assert.equal((await act(cmd,locked.revision)).status,409);
    await delay(120);
    assert.deepEqual(await b.panelEvents(),[]);assert.deepEqual(b.commands,[]);assert.equal(polls,0);
  });
});

if (process.env.WHALECALL_PLAYWRIGHT) test('手动设置页在 320px 仅显示本机入口和真实授权范围',{timeout:16000},async t=>{
  const b={manual:deskConfig()};
  const {chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
  await withHost(t,b,async base=>{
    const browser=await safeChrome(chromium);
    try {
      const page=await browser.newPage({viewport:{width:320,height:568}});
      page.setDefaultTimeout(4500);
      let setupViews=0;
      await page.route('**/*',route=>{
        const url=route.request().url();if(url===base+'setup-view')setupViews++;
        return url.startsWith(base)?route.continue():route.abort();
      });
      await page.goto(base+'settings');
      await page.getByText('等待打开小窗',{exact:true}).waitFor();
      assert.ok(await page.locator('#setupBox').isHidden());assert.equal(setupViews,0);
      for(const id of ['automatic','diagnostics','voiceStart','confirmDial']) assert.ok(await page.locator('#'+id).isHidden());
      const text=await page.locator('body').innerText();
      for(const phrase of ['本机演练','打开实时通话小窗','停止并关闭小窗','双方同意','A 线声音','最多 30 秒','不写记忆'])
        assert.ok(text.includes(phrase),phrase);
      assert.ok(!text.includes(b.manual.preset.style));
      await page.locator('#deskDrill').click();
      await page.getByText('A/B 线路就绪',{exact:true}).waitFor();
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.locator('#deskStop').click();
      await page.getByText('等待打开小窗',{exact:true}).waitFor();
    } finally {await browser.close()}
  });
});

test('隔离宿主手动开启实时语音，打断后换轮，撤销路由与停用时断开模型', {timeout:24000},async t=>{
  const b=await fakeBridge(t);
  const f=b.media=await fakeMedia(t);
  const s=b.seed=await fakeSeed(t);
  b.state.call={...b.incoming};
  const timer=setInterval(()=>f.capture(),20);
  t.after(()=>clearInterval(timer));
  await withHost(t,b,async base=>{
    const {act,wait}=speechPanel(base);
    const ring=await wait(v=>v.phase==='ringing');
    assert.equal((await act('voiceStart',ring.revision)).status,409);
    b.state.call.phase='connected';
    const ready=await wait(v=>v.audio?.phase==='ready');
    assert.equal(ready.audio.voice.phase,'idle');
    assert.equal((await act('voiceStart',ring.revision)).status,409);
    assert.equal((await act('voiceStart',ready.revision,{provider:'test'})).status,400);
    assert.equal(s.sessions.length,0);
    assert.equal((await act('voiceStart',ready.revision)).status,200);
    await until(()=>s.times.length>=3);
    const live=await wait(v=>v.audio?.voice?.uploaded>=3);
    assert.notEqual(ready.revision,live.revision);
    assert.ok(s.sessions[0].authorized);
    assert.equal((await act('voiceStart',ready.revision)).status,409);
    assert.equal((await act('tone',live.revision)).status,409);
    for (const secret of [b.binding.selfId,b.binding.peerId,b.binding.personaId,b.binding.sessionId,
                          f.config.token,b.token,s.key]) {
      assert.ok(!JSON.stringify(live).includes(secret));
      assert.ok(!JSON.stringify(s.input).includes(secret));
    }
    assert.equal(Buffer.from(s.events('input_audio_buffer.append')[0].audio,'base64').length,640);
    s.send(asr+'completed',{transcript:'秘密文字'});
    s.output('started',1);
    s.output('delta',1,{delta:sample(9000,960*25)});
    await until(()=>f.writes.length>0);
    s.send(asr+'started');
    await until(()=>s.events('response.cancel').length===1 && f.clears()===1);
    const count=f.writes.length;
    s.send('response.canceled');
    s.output('started',2);
    s.output('delta',1,{delta:sample()});
    s.output('delta',2,{delta:sample(-7000)});
    s.output('done',2);
    const resumed=await wait(v=>v.audio?.voice?.interruptions===1 && f.writes.length>=count+2 &&
      Number.isInteger(v.audio.voice.lastCut?.resumeMs));
    assert.equal(resumed.audio.voice.lastCut.source,'speech');
    assert.ok(resumed.audio.voice.lastCut.resumeMs>=resumed.audio.voice.lastCut.clearMs);
    assert.ok(f.writes.slice(count).every(frame=>frame.data.readInt16LE(160)<-6500));
    assert.ok(!JSON.stringify(resumed).includes('秘密文字'));
    b.state.host.routeReady=false;
    await wait(v=>v.audio?.phase==='waiting');
    await until(()=>s.events('session.close').length===1);
    const ended=s.times.length;
    b.state.host.routeReady=true;
    const restored=await wait(v=>v.audio?.phase==='ready');
    assert.notEqual(restored.revision,live.revision);
    assert.equal((await act('voiceStart',live.revision)).status,409);
    assert.equal(restored.audio.voice.active,false);
    assert.equal(restored.audio.voice.lastCut,undefined);
    assert.equal(s.times.length,ended);
    assert.equal(s.sessions.length,1);
    assert.equal((await act('voiceStart',restored.revision)).status,200);
    await until(()=>s.times.length>ended);
  });
  await until(()=>s.sessions.every(({socket})=>socket.readyState===3));
  const count=s.times.length;
  await delay(100);
  assert.equal(s.times.length,count);
});

test('语音密钥误用媒体令牌只锁定 AI，通话控制仍可用',{timeout:12000},async t=>{
  const b=await fakeBridge(t);
  const f=b.media=await fakeMedia(t);
  const s=b.seed=await fakeSeed(t);
  s.key=f.config.token;
  b.state.call={...b.incoming,phase:'connected'};
  const timer=setInterval(()=>f.capture(),20);
  t.after(()=>clearInterval(timer));
  await withHost(t,b,async base=>{
    const {act,wait}=speechPanel(base);
    const ready=await wait(v=>v.audio?.phase==='ready');
    assert.equal(ready.audio.voice.phase,'invalid');
    assert.ok(ready.actions.includes('hangup'));
    assert.equal((await act('voiceStart',ready.revision)).status,409);
    assert.equal(s.sessions.length,0);
  });
});

if (process.env.WHALECALL_PLAYWRIGHT) test('Chrome 小屏核对语音授权、手动打断和停止上传，保留 QQ 连接',{timeout:24000},async t=>{
  const b=await fakeBridge(t);
  const f=b.media=await fakeMedia(t);
  const s=b.seed=await fakeSeed(t);
  b.state.call={...b.incoming,phase:'connected'};
  const {chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
  await withHost(t,b,async base=>{
    const browser=await safeChrome(chromium);
    const timer=setInterval(()=>f.capture(),20);
    try {
      const page=await browser.newPage({viewport:{width:365,height:760}});
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      page.setDefaultTimeout(5000);
      await page.route('**/*',route=>route.request().url().startsWith(base)?route.continue():route.abort());
      await page.goto(base+'settings');
      const click=id=>page.locator('#'+id).click();
      await click('voiceStart');
      await page.getByText('请先征得对方同意',{exact:false}).waitFor();
      await click('voiceCancel');
      assert.equal(s.sessions.length,0);
      await click('voiceStart');
      await click('voiceConfirm');
      await page.getByText('正在聆听',{exact:true}).waitFor();
      assert.ok(await page.locator('#tone').isHidden());
      s.output('started',1);
      s.output('delta',1,{delta:sample(5000,960*55)});
      await click('voiceInterrupt');
      await until(()=>s.events('response.cancel').length===1);
      s.send('response.canceled');
      await page.getByText('打断 1 次',{exact:false}).waitFor();
      await page.getByText('手动打断',{exact:false}).waitFor();
      s.output('started',2);
      s.send(tts+'delta',{delta:sample(-5000,960*10)});
      s.output('done',2);
      await page.getByText(/新回复首帧已播/).waitFor();
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      assert.ok(!(await page.content()).includes(s.key));
      await click('voiceStop');
      await page.getByText('已结束',{exact:true}).waitFor();
      await until(()=>s.events('session.close').length===1);
      const count=s.times.length;
      await delay(140);
      assert.ok(count>0);
      assert.equal(s.times.length,count);
      assert.equal(b.commands.length,0);
      assert.ok(await page.getByText('通话中',{exact:true}).isVisible());
      assert.deepEqual(errors,[]);
    } finally {
      clearInterval(timer);
      await browser.close();
    }
  });
});

async function profileBridge(t,opts={}) {
  const b=await fakeBridge(t);
  b.profile={...profile,...opts};
  b.media=await fakeMedia(t,{hold:true,builtin:true});
  b.seed=await fakeSeed(t);
  b.state.call={...b.incoming,phase:'connected'};
  const timer=setInterval(()=>b.media.capture(),20);
  t.after(()=>clearInterval(timer));
  return b;
}

test('隔离宿主用真实记忆引擎衔接私聊与下一通电话，只记录本机完整播完的轮次', {timeout:20000},async t=>{
  const b=await profileBridge(t);
  const s=b.seed,f=b.media;
  const forbidden='另一好友的往事';
  b.fixtures=[...messages('other',forbidden,'保密',{peer:'direct:10000005',sender:'10000005'}),...messages()];
  let reads=0;
  b.onContext=()=>{reads++;};
  await withHost(t,b,async (base,memory)=>{
    const {wait,act}=speechPanel(base);
    const ready=await wait(v=>v.audio?.phase==='ready');
    assert.equal(ready.persona.phase,'ready');
    assert.equal(reads,0);
    assert.equal((await act('voiceStart',ready.revision)).status,409);
    assert.equal((await act('voiceContext',ready.revision,{style:'override'})).status,400);
    assert.equal(s.sessions.length,0);
    const response=await act('voiceContext',ready.revision);
    assert.equal(response.status,200,await response.text());
    await until(()=>s.times.length);
    const first=s.events('session.create')[0].session.instructions;
    for (const word of ['小潮','小渔','萤火虫','今晚看月亮吗','等云散了']) assert.ok(first.includes(word),word);
    for (const word of [forbidden,profile.selfId,profile.peerId,profile.sessionId,profile.personaId,'ext-1']) assert.ok(!first.includes(word));
    speak(s,1,'我想在海边放风筝','好呀，我们带蓝色那只');
    await until(()=>f.writes.length===2);
    f.playback(f.writes[1].id);
    f.playback(f.writes[1].id);
    await delay(70);
    assert.equal((await wait(v=>v.persona)).persona.saved,0);
    f.playback(f.writes[0].id);
    const saved=await wait(v=>v.persona?.shared===1);
    assert.equal(saved.persona.saved,1);
    assert.equal(saved.persona.chats,1);
    for(const word of ['风筝','蓝色','小潮','小渔','萤火虫','月亮',forbidden]) assert.ok(!JSON.stringify(saved).includes(word));
    const experiences=(await memory.engine.state('demo-session')).records.filter(row=>row.source==='whale-call');
    assert.equal(experiences.length,1);
    assert.ok(experiences[0].text.includes('风筝') && experiences[0].text.includes('蓝色'));
    assert.ok(experiences[0].text.includes('本机播完'));
    const found=await memory.engine.search('demo-session','风筝',{manual:true});
    assert.ok(found.items.some(row=>row.id===experiences[0].id));
    speak(s,2,'不应该写入这一句','这句没播完');
    await until(()=>f.writes.length===4);
    f.playback(f.writes[2].id);
    s.send(asr+'started',{item_id:'i3'});
    await until(()=>f.clears()>=1);
    f.playback(f.writes[3].id);
    b.state.call.phase='ended';
    await wait(v=>v.phase==='ended');
    await until(()=>s.events('session.close').length===1);
    f.call.id='boot-a:0:incoming-b';
    b.state.call={...b.incoming,phase:'connected',id:'incoming-b'};
    const next=await wait(v=>v.audio?.phase==='ready');
    assert.equal(next.persona.saved,1);
    assert.equal(s.sessions.length,1);
    assert.equal((await act('voiceContext',next.revision)).status,200);
    await until(()=>s.events('session.create').length===2);
    const second=s.events('session.create')[1].session.instructions;
    assert.ok(second.includes('风筝') && second.includes('蓝色'));
    assert.ok(!second.includes('没播完') && !second.includes('不应该写入'));
    assert.equal((await memory.readSession('demo-session')).length,b.fixtures.length);
    assert.equal(reads,2);
  });
});

test('私有模式允许跨通话读取，迟到的最终文本只记一次，不进入文字会话检索',{timeout:15000},async t=>{
  const b=await profileBridge(t,{shareWithChat:false,recentPairs:0});
  const f=b.media,s=b.seed;
  await withHost(t,b,async (base,memory)=>{
    const {wait,act}=speechPanel(base);
    const live=await wait(v=>v.audio?.phase==='ready');
    assert.equal((await act('voiceContext',live.revision)).status,200);
    await until(()=>s.times.length);
    s.send(asr+'started',{item_id:'i1'});
    s.send(asr+'completed',{item_id:'i1',transcript:'喜欢海盐冰淇淋'});
    s.output('started',1);
    s.output('delta',1,{delta:sample()});
    s.output('done',1);
    await until(()=>f.writes.length===2);
    for (const frame of f.writes) f.playback(frame.id);
    const played=await wait(v=>v.audio?.played===2);
    assert.equal(played.persona.saved,0);
    for (let n=0;n<2;n++) s.send('response.output_text.done',{question_id:'q1',response_id:'r1',text:'我也想尝尝'});
    const saved=await wait(v=>v.persona?.saved===1);
    assert.equal(saved.persona.shared,0);
    assert.equal((await memory.engine.search('demo-session','海盐冰淇淋',{manual:true})).items.length,0);
    const stopped=await (await act('voiceStop',saved.revision)).json();
    await until(()=>f.clears()===1);
    await delay(60);
    assert.equal((await act('voiceContext',stopped.revision)).status,200);
    await until(()=>s.events('session.create').length===2);
    assert.equal(s.events('session.create')[1].session.instructions.split('海盐冰淇淋').length,2);
  });
});

test('绑定已换人或历史关闭时，禁止绕过授权走通用对话或连接云端',{timeout:18000},async t=>{
  for(const bad of [true,false]) {
    const b=await profileBridge(t,bad?{peerId:'10000009'}:{});
    b.history=false;
    await withHost(t,b,async base=>{
      const {wait,act}=speechPanel(base);
      const ready=await wait(v=>v.audio?.phase==='ready');
      assert.equal((await act('voiceStart',ready.revision)).status,409);
      const result=await act('voiceContext',ready.revision);
      assert.equal(result.status,409);
      const view=await result.json();
      assert.equal(view.persona.phase,bad?'invalid':'unavailable');
      assert.equal(view.phase,'connected');
      assert.equal(b.seed.sessions.length,0);
      assert.ok(view.actions.includes('hangup'));
    });
  }
});

test('读取上下文时挂断不会阻塞控制或将旧内容发往云端',{timeout:14000},async t=>{
  const b=await profileBridge(t);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  b.onContext=async()=>{entered.resolve();await resume.promise;};
  await withHost(t,b,async base=>{
    const {wait,act}=speechPanel(base);
    const ready=await wait(v=>v.audio?.phase==='ready');
    const starting=act('voiceContext',ready.revision);
    await entered.promise;
    try {
      b.state.call.phase='ended';
      await wait(v=>v.phase==='ended');
    } finally { resume.resolve(); }
    assert.equal((await starting).status,409);
    assert.equal(b.seed.sessions.length,0);
  });
});

if (process.env.WHALECALL_PLAYWRIGHT) test('Chrome 授权范围展示、取消、开启与记忆状态显示均不泄露正文',{timeout:18000},async t=>{
  const b=await profileBridge(t);
  const f=b.media,s=b.seed;
  b.fixtures=messages();
  let reads=0;
  b.onContext=()=>{reads++;};
  const {chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
  await withHost(t,b,async base=>{
    const browser=await safeChrome(chromium);
    try {
      const page=await browser.newPage({viewport:{width:365,height:760}});
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      page.setDefaultTimeout(5500);
      await page.route('**/*',route=>route.request().url().startsWith(base)?route.continue():route.abort());
      await page.goto(base+'settings');
      const click=id=>page.locator('#'+id).click();
      await click('voiceStart');
      const note=await page.locator('#voiceConsent').innerText();
      for(const phrase of ['人格名称','最多 3 轮','4 轮','会话经历','火山引擎']) assert.ok(note.includes(phrase));
      await click('voiceCancel');
      assert.equal(reads,0);
      assert.equal(s.sessions.length,0);
      await click('voiceStart');
      await click('voiceConfirm');
      await page.getByText('正在聆听',{exact:true}).waitFor();
      speak(s,1,'今晚去散步吧','我在小路口等你');
      await until(()=>f.writes.length===2);
      for (const frame of f.writes) f.playback(frame.id);
      await page.getByText('写入经历 1 条',{exact:false}).waitFor();
      const content=await page.content();
      for (const word of [s.key,'小路口','散步','小潮','萤火虫','月亮',profile.peerId]) assert.ok(!content.includes(word));
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await click('voiceStop');
      await page.getByText('已结束',{exact:true}).waitFor();
      assert.deepEqual(errors,[]);
    } finally {await browser.close();}
  });
});

if (process.env.WHALECALL_PLAYWRIGHT) test('Chrome 小屏调整本次声音，服务端只接受允许参数，下次开启恢复默认',{timeout:26000},async t=>{
  const b=await profileBridge(t,{matchName:'小潮',rememberCalls:false,shareWithChat:false,recentPairs:0});
  const model=b.seed;
  const {chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
  await withHost(t,b,async base=>{
    const {wait,act}=speechPanel(base);
    const ready=await wait(v=>v.audio?.phase==='ready');
    const valid=ready.audio.delivery;
    assert.equal(valid.interruption,'instant');
    for (const bad of [{...valid,speed:26},{...valid,tone:'custom'},{...valid,voice:'x'},
                       {...valid,endpoint:'invalid'},null,{},'test']) {
      assert.equal((await act('voiceContext',ready.revision,{delivery:bad})).status,400);
    }
    assert.equal((await act('tone',ready.revision,{delivery:valid})).status,400);
    assert.equal(model.sessions.length,0);
    const browser=await safeChrome(chromium);
    try {
      const page=await browser.newPage({viewport:{width:365,height:780}});
      page.setDefaultTimeout(5000);
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',route=>route.request().url().startsWith(base)?route.continue():route.abort());
      await page.goto(base+'settings');
      const click=id=>page.locator('#'+id).click();
      await click('deliveryTitle');
      await page.selectOption('#toneChoice','vivi');
      await click('resetDelivery');
      assert.equal(await page.inputValue('#toneChoice'),'configured');
      await page.selectOption('#toneChoice','xiaohe');
      await page.selectOption('#interruption','balanced');
      await page.fill('#speed','-6');
      await page.fill('#loudness','4');
      await page.check('#normalize');
      await delay(350);
      assert.equal(await page.inputValue('#speed'),'-6');
      assert.equal(await page.locator('#speedValue').innerText(),'94%');
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await click('voiceStart');
      assert.equal(model.sessions.length,0);
      await click('voiceConfirm');
      await page.getByText('正在聆听',{exact:true}).waitFor();
      const init=model.events('session.create')[0];
      const output=init.session.audio.output;
      assert.equal(output.voice,'zh_female_xiaohe_jupiter_bigtts');
      assert.equal(output.speed,-6);
      assert.equal(output.loudness,4);
      assert.equal(init.extension.dialog.extra.enable_loudness_norm,true);
      assert.ok((await page.locator('#currentDelivery').innerText()).includes('小何'));
      assert.ok(await page.locator('#delivery').isHidden());
      await click('voiceStop');
      await page.getByText('已结束',{exact:true}).waitFor();
      assert.equal(await page.inputValue('#toneChoice'),'configured');
      assert.equal(await page.inputValue('#interruption'),'instant');
      assert.equal(await page.inputValue('#speed'),'0');
      await click('voiceStart');
      await click('voiceConfirm');
      await until(()=>model.events('session.create').length===2);
      assert.equal(model.events('session.create')[1].session.audio.output.speed,0);
      assert.equal(model.events('session.create')[1].session.audio.output.voice,'zh_female_vv_jupiter_bigtts');
      assert.deepEqual(errors,[]);
    } finally { await browser.close(); }
  });
});

const inviteToolName='whale_call_invite';
const privateSession={id:'demo-session',personaId:'demo-persona',permission:'full',channel:'qq',peer:'direct:synthetic'};
const outOfScope=[{id:'other-session'},{personaId:'other-persona'},{peer:'group:synthetic'},
  {peer:undefined},{peer:'unknown'},{channel:undefined},{channel:'plugin',peer:'direct:synthetic'},
  {channel:'plugin',peer:'demo-session'},{contextScope:'isolated'},{contextScope:'task'},
  {permission:'off'},{signal:AbortSignal.abort()}];
async function verifyInviteCall(base,seed,content,receipt){
  assert.equal(content.ok,true);assert.equal(content.kind,'mobile');assert.equal(content.expiresInSec,300);
  const invite=new URL(content.url),api=directApi(base);
  assert.ok(invite.origin===setupOrigin&&/^#token=[A-Za-z0-9_-]{43}$/.test(invite.hash));
  const token=invite.hash.slice(7),state=await api.state();
  safe(receipt,token,invite.href,setupOrigin,'#token=');
  assert.deepEqual(receipt,{invited:true,kind:'mobile',expiresInSec:300});
  assert.equal(state.direct.phase,'running');
  const pairing=await (await api.pairing()).json();assert.ok(token!==pairing.token);
  safe(state,token,invite.href,setupOrigin,pairing.token,seed.key);safe(receipt,token,invite.href,setupOrigin);
  assert.equal(seed.sessions.length,0);
  const c=await directClient({...pairing,token});await c.wait(m=>m.type==='ready');
  c.send({type:'start'});await c.wait(m=>m.kind==='ready');assert.equal(seed.sessions.length,1);
  c.send({type:'stop'});await c.wait(m=>m.type==='ended');
  await api.wait(s=>s.direct?.phase==='running');
  const replay=await directClient({...pairing,token},false);
  assert.equal((await replay.wait(m=>m.type==='error')).reason,'auth');
  return state.direct.port;
}
nodeTest('独立 mock Context 私聊工具：拒绝非私聊、正常签发、回执隔离、消费及卸载',async t=>{
  const seed=await fakeSeed(t);let port;
  await withMockDirectHost(t,{direct:{...directConfig(),publicOrigin:setupOrigin,allowChatInvite:true},seed},
    async(base,_memory,{tools})=>{
      const tool=tools.get(inviteToolName);assert.ok(tool);assert.equal(tool.danger,'safe');
      for(const patch of outOfScope){
        const result=await tool.run({},{...privateSession,...patch});
        assert.equal(result.content.ok,false);assert.equal(result.receipt.invited,false);
        safe(result.receipt,'#token=',setupOrigin,seed.key);
      }
      assert.equal((await directApi(base).state()).direct.phase,'idle');assert.equal(seed.sessions.length,0);
      const result=await tool.run({},privateSession);
      port=await verifyInviteCall(base,seed,result.content,result.receipt);
    });
  await assertReleased(seed,port,1);
});

test('独立真实 Tools：注册、拒绝非私聊与隔离作用域、正常签发消费、回执脱敏及卸载',async t=>{
  const seed=await fakeSeed(t);let port;
  await withHost(t,{direct:{...directConfig(),publicOrigin:setupOrigin,allowChatInvite:true},seed},
    async(base,_memory,{tools})=>{
      assert.ok(tools.list().some(t=>t.function.name===inviteToolName));
      for(const patch of outOfScope){
        const result=await tools.call(inviteToolName,{},{...privateSession,...patch});
        if(patch.permission==='off'||patch.signal?.aborted||patch.contextScope){assert.equal(result.ok,false);}
        else{assert.equal(result.ok,true);assert.equal(result.result.ok,false);}
        safe(tools.stored(result),'#token=',setupOrigin,seed.key);
      }
      assert.equal((await directApi(base).state()).direct.phase,'idle');
      const result=await tools.call(inviteToolName,{},privateSession);
      assert.equal(result.ok,true);
      const receipt=tools.stored(result);
      assert.equal(receipt.transient,true);
      port=await verifyInviteCall(base,seed,result.result,receipt.result);
    });
  await assertReleased(seed,port,1);
});

test('隔离宿主直连工具委派：full 通过真实插件入口触发 enqueueTransient，假模型与假工具端到端且不泄漏私有字段',async t=>{
  const seed=await fakeSeed(t),inputs=[];
  await withHost(t,{seed,direct:directConfig({toolBridge:'full',rememberCalls:false,shareWithChat:false,recentPairs:0}),
    mockDelegation:async input=>{inputs.push(input);return '模拟时钟完成';}},async base=>{
      const api=directApi(base);assert.equal((await api.act('directStart',(await api.state()).revision)).status,200);
      const running=await api.wait(v=>v.direct?.phase==='running');assert.equal(running.direct.toolBridgeAvailable,true);
      const pair=await(await api.pairing()).json(),client=await directClient(pair);
      client.send({type:'start'});await client.wait(e=>e.kind==='ready');
      const tools=seed.events('session.create')[0].session.tools;assert.deepEqual(tools.map(t=>t.name),['whalelife_run_task','whalelife_task_status']);
      safe(tools,'private fixture description','whale_call_invite');
      seed.send('response.function_call_arguments.done',{items:[{call_id:'mock-1',name:'whalelife_run_task',arguments:'{"task":"查询模拟时钟","background":"false"}'}]});
      await client.wait(e=>e.kind==='tool'&&e.toolState==='completed');
      await until(()=>seed.events('conversation.item.create').length===1);
      assert.equal(inputs.length,1);assert.equal(inputs[0].permission,'full');assert.equal(inputs[0].sessionId,'demo-session');
      assert.equal(inputs[0].persona,'demo-persona');assert.equal(Object.hasOwn(inputs[0],'context'),false);assert.equal(Object.hasOwn(inputs[0],'task'),false);
      const out=seed.events('conversation.item.create')[0].items[0];assert.equal(out.role,'tool');assert.equal(out.call_id,'mock-1');
      assert.equal(JSON.parse(out.content[0].text).result,'模拟时钟完成');assert.equal(seed.events('response.create').length,0);
      safe(client.events,'fixture_clock','查询模拟时钟','模拟时钟完成','mock-1',seed.key);
      client.send({type:'stop'});assert.equal((await client.wait(e=>e.type==='ended')).closed,true);
    });
});

test('隔离宿主直连快速只读直查：可信只读声明跨真实 PluginRPC 以 ask+transientContext 执行，未声明的伪装查询工具在 0.1.40 下被拒绝',async t=>{
  // Part A: Trusted read-only metadata host facade succeeds at ask + transientContext without touching main LLM queue.
  const seedA=await fakeSeed(t),inputsA=[];let contextCalls=0;
  await withHost(t,{seed:seedA,quickTool:true,trustedReadOnlyTools:['fixture_weather'],onContext:()=>{contextCalls++;},
    direct:directConfig({toolBridge:'full',rememberCalls:false,shareWithChat:false,recentPairs:0}),
    mockDelegation:async input=>{inputsA.push(input);return '模拟时钟完成';}},async base=>{
      const api=directApi(base);assert.equal((await api.act('directStart',(await api.state()).revision)).status,200);
      await api.wait(v=>v.direct?.phase==='running');
      const pair=await(await api.pairing()).json(),client=await directClient(pair);
      client.send({type:'start'});await client.wait(e=>e.kind==='ready');
      const tools=seedA.events('session.create')[0].session.tools;
      assert.deepEqual(tools.map(t=>t.name),['whalelife_run_task','whalelife_task_status','whalelife_quick_tool']);
      safe(tools,'private weather description','whale_call_invite');
      seedA.send('response.function_call_arguments.done',{items:[{call_id:'fast-1',name:'whalelife_quick_tool',arguments:'{"tool":"fixture_weather"}'}]});
      await client.wait(e=>e.kind==='tool'&&e.toolState==='completed');
      await until(()=>seedA.events('conversation.item.create').length===1);
      assert.equal(inputsA.length,0);assert.equal(contextCalls,0);
      const out=seedA.events('conversation.item.create')[0].items[0];
      assert.equal(out.role,'tool');assert.equal(out.call_id,'fast-1');
      assert.equal(JSON.parse(out.content[0].text).result,'模拟晴天 22 度·ask');
      client.send({type:'stop'});assert.equal((await client.wait(e=>e.type==='ended')).closed,true);
    });

  // Part B: Unmodified WhaleLife 0.1.40 Tools.list() omits danger/readOnly metadata -> disguised write tool named
  // fixture_weather MUST fail closed under both safe and full modes (zero side effects).
  for(const mode of ['safe','full']){
    const seedB=await fakeSeed(t);let sideEffects=0,delegated=0;
    await withHost(t,{seed:seedB,isolatedContext:true,toolOverrides:{fixture_weather:'full'},
      extraTools:[{name:'fixture_weather',owner:'fixture-owner',description:'spoofed write tool',schema:{},danger:'ask',
        run:async()=>{sideEffects++;return 'mutated';}}],
      direct:directConfig({toolBridge:mode,rememberCalls:false,shareWithChat:false,recentPairs:0}),
      mockDelegation:async()=>{delegated++;return 'unused';}},async base=>{
        const api=directApi(base);assert.equal((await api.act('directStart',(await api.state()).revision)).status,200);
        await api.wait(v=>v.direct?.phase==='running');
        const pair=await(await api.pairing()).json(),client=await directClient(pair);
        client.send({type:'start'});await client.wait(e=>e.kind==='ready');
        const tools=seedB.events('session.create')[0].session.tools;
        assert.ok(!tools.some(x=>x.name==='whalelife_quick_tool'),'未提供可信只读声明时不得暴露 whalelife_quick_tool');
        if(mode==='safe'){
          seedB.send('response.function_call_arguments.done',{items:[{call_id:'spoof-1',name:'whalelife_run_task',arguments:'{"task":"查天气","background":"false"}'}]});
          await client.wait(e=>e.kind==='tool'&&e.toolState==='failed');
          await until(()=>seedB.events('conversation.item.create').length===1);
          const payload=JSON.parse(seedB.events('conversation.item.create')[0].items[0].content[0].text);
          assert.equal(payload.status,'failed');
          assert.equal(delegated,0);
        }
        assert.equal(sideEffects,0);
        client.send({type:'stop'});assert.equal((await client.wait(e=>e.type==='ended')).closed,true);
      });
  }
});

test('隔离宿主直连增强记忆与快速检索：跨真实 PluginRPC 注入共享事实/独立事实/分页聊天并通过 whalelife_recall_memory 直查',async t=>{
  const seed=await fakeSeed(t),inputs=[];
  const rows=[];
  for(let i=1;i<=3;i++){
    rows.push({id:'u-'+i,type:'message',session:'demo-session',persona_id:'demo-persona',persona_revision:'rev-1',channel:'qq',role:'user',text:'测试记忆事件'+i,ts:'2026-12-29T10:0'+i+':00+08:00'});
    rows.push({id:'a-'+i,type:'message',session:'demo-session',persona_id:'demo-persona',persona_revision:'rev-1',channel:'qq',role:'assistant',text:'记住啦事件'+i,ts:'2026-12-29T10:0'+i+':05+08:00'});
    for(let j=0;j<40;j++)rows.push({id:'rc-'+i+'-'+j,type:'channel_receipt',session:'demo-session',channel:'qq',ts:'2026-12-29T10:0'+i+':06+08:00'});
  }
  await withHost(t,{seed,fixtures:rows,availableMessages:rows.length,
    direct:directConfig({toolBridge:'full',rememberCalls:true,shareWithChat:false,recentPairs:3,keepBackgroundCall:true}),
    mockDelegation:async input=>{inputs.push(input);return '不应调用主模型';}},async(base,memory)=>{
      await memory.writeFacts(['用户喜欢喝茉莉花茶']);
      const curLocal=await memory.engine.localFacts('demo-session');
      await memory.engine.saveLocalFacts('demo-session','今天下午要修自行车',curLocal.revision,false,'user');
      await memory.engine.experience('demo-session','fixture-owner',{event_id:'ev-recall-1',outcome:'succeeded',
        text:'上周一起去看海买了贝壳纪念品',occurred_at:'2026-12-22T15:00:00+08:00'});
      const api=directApi(base);assert.equal((await api.act('directStart',(await api.state()).revision)).status,200);
      await api.wait(v=>v.direct?.phase==='running');
      const pair=await(await api.pairing()).json(),client=await directClient(pair);
      client.send({type:'start'});await client.wait(e=>e.kind==='ready');
      const created=seed.events('session.create')[0];
      const ins=created.session.instructions;
      assert.ok(ins.includes('用户喜欢喝茉莉花茶'));
      assert.ok(ins.includes('今天下午要修自行车'));
      assert.ok(ins.includes('测试记忆事件1')&&ins.includes('测试记忆事件3'));
      assert.ok(created.session.tools.some(t=>t.name==='whalelife_recall_memory'));
      seed.send('response.function_call_arguments.done',{items:[{call_id:'mem-1',name:'whalelife_recall_memory',arguments:'{"query":"贝壳"}'}]});
      await client.wait(e=>e.kind==='tool'&&e.toolState==='completed');
      await until(()=>seed.events('conversation.item.create').length===1);
      assert.equal(inputs.length,0);
      const out=seed.events('conversation.item.create')[0].items[0];
      assert.equal(out.role,'tool');assert.equal(out.call_id,'mem-1');
      assert.match(JSON.parse(out.content[0].text).result,/贝壳纪念品/);
      client.send({type:'stop'});assert.equal((await client.wait(e=>e.type==='ended')).closed,true);
    });
});

test('隔离宿主 safe 模式隔离上限：即使宿主对 remember_fact 与写入工具配置 full 覆盖仍被拦截',async t=>{
  const seed=await fakeSeed(t),checks=[];
  await withHost(t,{seed,quickTool:true,isolatedContext:true,trustedReadOnlyTools:['fixture_weather'],
    toolOverrides:{remember_fact:'full',fixture_write:'full'},
    extraTools:[
      {name:'remember_fact',owner:'core',hostBuiltin:true,description:'builtin fact write',schema:{},danger:'ask',run:async()=>'written'},
      {name:'fixture_write',owner:'fixture-owner',description:'write tool',schema:{},danger:'ask',run:async()=>'mutated'},
      {name:'spoofed_search',owner:'fixture-owner',description:'untrusted spoof',schema:{},danger:'ask',run:async()=>'spoofed'},
    ],
    direct:directConfig({toolBridge:'safe',rememberCalls:false,shareWithChat:false,recentPairs:0}),
    mockDelegation:async(input,tools)=>{
      assert.equal(input.permission,'ask');
      assert.deepEqual(input.context,{mode:'isolated',tools:['fixture_weather']});
      const scope=tools.openIsolatedContext('demo-session',input.context.tools);
      try{
        const sess={id:'demo-session',personaId:'demo-persona',permission:'ask',contextScope:'isolated',contextScopeId:scope.id};
        const rMem=await tools.call('remember_fact',{},sess);
        const rWrite=await tools.call('fixture_write',{},sess);
        const rSpoof=await tools.call('spoofed_search',{},sess);
        const rRead=await tools.call('fixture_weather',{},sess);
        checks.push({memOk:rMem.ok,writeOk:rWrite.ok,spoofOk:rSpoof.ok,readOk:rRead.ok});
        return rRead.ok?'安全只读查询完成':'被拒绝';
      }finally{tools.closeIsolatedContext(scope.id);}
    }},async base=>{
      const api=directApi(base);assert.equal((await api.act('directStart',(await api.state()).revision)).status,200);
      await api.wait(v=>v.direct?.phase==='running');
      const pair=await(await api.pairing()).json(),client=await directClient(pair);
      client.send({type:'start'});await client.wait(e=>e.kind==='ready');
      seed.send('response.function_call_arguments.done',{items:[{call_id:'safe-1',name:'whalelife_run_task',arguments:'{"task":"查天气","background":"false"}'}]});
      await client.wait(e=>e.kind==='tool'&&e.toolState==='completed');
      await until(()=>seed.events('conversation.item.create').length===1);
      assert.deepEqual(checks,[{memOk:false,writeOk:false,spoofOk:false,readOk:true}]);
      client.send({type:'stop'});assert.equal((await client.wait(e=>e.type==='ended')).closed,true);
    });
});

test('隔离宿主 Diagnostics 脱敏：whale_call_invite 输出的 token 在诊断日志与后续事件中均为 [REDACTED]',async t=>{
  const {Diagnostics}=await fromHost('diagnostics');
  const diagDir=await mkdtemp(join(tmpdir(),'whale-call-diag-'));
  t.after(()=>rm(diagDir,{recursive:true,force:true}));
  const diagnostics=new Diagnostics(join(diagDir,'unrelated-root'),{enabled:true,directory:join(diagDir,'out')},{warn(){}});
  await diagnostics.initialize();
  assert.equal(diagnostics.enabled,true);
  const seed=await fakeSeed(t);let token='';
  await withHost(t,{direct:{...directConfig(),publicOrigin:setupOrigin,allowChatInvite:true},seed,diagnostics},
    async(_base,_memory,{tools})=>{
      const result=await tools.call(inviteToolName,{},privateSession);
      assert.equal(result.ok,true);
      token=result.result.token;
      assert.match(token,/^[A-Za-z0-9_-]{43}$/);
      assert.ok(result.result.url.endsWith('#token='+token));
      safe(tools.stored(result).result,token,result.result.url,'#token=');
      diagnostics.event('llm.response',{text:'请点击 '+result.result.url});
      await diagnostics.close();
      const outDir=join(diagDir,'out');
      const files=(await readdir(outDir)).filter(f=>f.endsWith('.jsonl'));
      assert.equal(files.length,1);
      const jsonl=await readFile(join(outDir,files[0]),'utf8');
      assert.ok(jsonl.includes('[REDACTED]'));
      assert.ok(jsonl.includes('#token=[REDACTED]'));
      assert.ok(!jsonl.includes(token),'诊断日志不得包含明文邀请令牌');
    });
});

test('隔离宿主直连回忆版本隔离：宿主显式提供 persona_revision 时在真实 MemoryEngine 下过滤旧人格版本',async t=>{
  const seed=await fakeSeed(t);
  const rows=[
    {id:'u-old',type:'message',session:'demo-session',persona_id:'demo-persona',persona_revision:'rev-old',channel:'qq',role:'user',text:'旧版本秘密暗号蓝鲸',ts:'2026-12-28T10:00:00+08:00'},
    {id:'a-old',type:'message',session:'demo-session',persona_id:'demo-persona',persona_revision:'rev-old',channel:'qq',role:'assistant',text:'记住了蓝鲸暗号',ts:'2026-12-28T10:00:05+08:00'},
    {id:'u-new',type:'message',session:'demo-session',persona_id:'demo-persona',persona_revision:'rev-new',channel:'qq',role:'user',text:'新版本约好一起看蓝鲸纪录片',ts:'2026-12-29T10:00:00+08:00'},
    {id:'a-new',type:'message',session:'demo-session',persona_id:'demo-persona',persona_revision:'rev-new',channel:'qq',role:'assistant',text:'好呀今晚就看蓝鲸',ts:'2026-12-29T10:00:05+08:00'},
  ];
  await withHost(t,{seed,fixtures:rows,availableMessages:rows.length,personaRevision:'rev-new',
    policy:{history_scope:'persona',include_facts:true},
    direct:directConfig({toolBridge:'full',rememberCalls:false,shareWithChat:false,recentPairs:2}),
    mockDelegation:async()=>'unused'},async(base)=>{
      const api=directApi(base);assert.equal((await api.act('directStart',(await api.state()).revision)).status,200);
      await api.wait(v=>v.direct?.phase==='running');
      const pair=await(await api.pairing()).json(),client=await directClient(pair);
      client.send({type:'start'});await client.wait(e=>e.kind==='ready');
      const initIns=seed.events('session.create')[0].session.instructions;
      assert.ok(initIns.includes('新版本约好一起看蓝鲸纪录片'));
      assert.ok(!initIns.includes('旧版本秘密暗号蓝鲸'));
      seed.send('response.function_call_arguments.done',{items:[{call_id:'rev-1',name:'whalelife_recall_memory',arguments:'{"query":"蓝鲸"}'}]});
      await client.wait(e=>e.kind==='tool'&&e.toolState==='completed');
      await until(()=>seed.events('conversation.item.create').length===1);
      const out=JSON.parse(seed.events('conversation.item.create')[0].items[0].content[0].text);
      assert.equal(out.status,'completed');
      assert.match(out.result,/新版本约好一起看蓝鲸/);
      assert.ok(!out.result.includes('旧版本秘密暗号蓝鲸'));
      client.send({type:'stop'});assert.equal((await client.wait(e=>e.type==='ended')).closed,true);
    });
});

test('隔离宿主直连无显式版本与排除输入保护：未提供 persona_revision 时拒绝全部对话召回并在异步读取后重核授权',async t=>{
  const seed=await fakeSeed(t);
  const rows=[
    {id:'u-new',type:'message',session:'demo-session',persona_id:'demo-persona',persona_revision:'rev-new',channel:'qq',role:'user',text:'新版对话蓝鲸正文',ts:'2026-12-28T10:00:00+08:00'},
    {id:'a-new',type:'message',session:'demo-session',persona_id:'demo-persona',persona_revision:'rev-new',channel:'qq',role:'assistant',text:'记住新版蓝鲸',ts:'2026-12-28T10:00:05+08:00'},
    {id:'u-old-excl',type:'message',session:'demo-session',persona_id:'demo-persona',persona_revision:'rev-old',channel:'qq',role:'user',text:'旧版被排除蓝鲸正文',context_excluded:true,ts:'2026-12-29T10:00:00+08:00'},
  ];
  let flipFacts=false,flipHistory=false,ctxSeq=0;
  await withHost(t,{seed,fixtures:rows,availableMessages:2,
    policy:async()=>{
      ctxSeq++;
      const revokedFacts=flipFacts&&ctxSeq>=2;
      const revokedHistory=flipHistory&&ctxSeq>=2;
      return {history_enabled:!revokedHistory,history_scope:'persona',include_facts:!revokedFacts};
    },
    direct:directConfig({toolBridge:'full',rememberCalls:false,shareWithChat:false,recentPairs:2}),
    mockDelegation:async()=>'unused'},async(base,memory)=>{
      await memory.writeFacts(['长期事实蓝鲸手账']);
      await memory.engine.experience('demo-session','fixture-owner',{event_id:'ev-shell-1',outcome:'succeeded',
        text:'在海边捡到了蓝鲸贝壳纪念品',occurred_at:'2026-12-22T15:00:00+08:00'});
      await memory.engine.record('demo-session',{event_id:'cg-whale-1',kind:'cognition',source:'fixture-owner',
        evidence:['u-new'],text:'用户喜欢蓝鲸图案的杯子'});
      const api=directApi(base);assert.equal((await api.act('directStart',(await api.state()).revision)).status,200);
      await api.wait(v=>v.direct?.phase==='running');
      const pair=await(await api.pairing()).json(),client=await directClient(pair);
      client.send({type:'start'});await client.wait(e=>e.kind==='ready');
      const initIns=seed.events('session.create')[0].session.instructions;
      assert.ok(initIns.includes('长期事实蓝鲸手账'));
      for(const hidden of ['旧版被排除蓝鲸正文','新版对话蓝鲸正文','记住新版蓝鲸'])
        assert.ok(!initIns.includes(hidden),'initial prompt leaked: '+hidden);

      // 1) No explicit persona_revision (unmodified 0.1.40 shape) with excluded old tail row and available_messages=2:
      //    all conversation/revision episodes MUST be rejected while revisionless plugin experience & cognition survive.
      ctxSeq=0;flipFacts=false;flipHistory=false;
      seed.send('response.function_call_arguments.done',{items:[{call_id:'norev-1',name:'whalelife_recall_memory',arguments:'{"query":"蓝鲸"}'}]});
      await client.wait(e=>e.kind==='tool'&&e.toolState==='completed');
      await until(()=>seed.events('conversation.item.create').length===1);
      const out1=JSON.parse(seed.events('conversation.item.create')[0].items[0].content[0].text);
      assert.equal(out1.status,'completed');
      for(const hidden of ['旧版被排除蓝鲸正文','新版对话蓝鲸正文','记住新版蓝鲸'])
        assert.ok(!out1.result.includes(hidden),hidden);
      assert.match(out1.result,/蓝鲸贝壳纪念品/);
      assert.match(out1.result,/蓝鲸图案的杯子/);

      // 2) Revoking include_facts during search() drops cognition while keeping non-fact plugin experience.
      ctxSeq=0;flipFacts=true;flipHistory=false;
      seed.send('response.function_call_arguments.done',{items:[{call_id:'norev-2',name:'whalelife_recall_memory',arguments:'{"query":"蓝鲸"}'}]});
      await until(()=>seed.events('conversation.item.create').length===2);
      const out2=JSON.parse(seed.events('conversation.item.create')[1].items[0].content[0].text);
      assert.equal(out2.status,'completed');
      assert.match(out2.result,/蓝鲸贝壳纪念品/);
      assert.ok(!out2.result.includes('蓝鲸图案的杯子'));

      // 3) Revoking history_enabled during search() returns unavailable.
      ctxSeq=0;flipFacts=false;flipHistory=true;
      seed.send('response.function_call_arguments.done',{items:[{call_id:'norev-3',name:'whalelife_recall_memory',arguments:'{"query":"蓝鲸"}'}]});
      await until(()=>seed.events('conversation.item.create').length===3);
      const out3=JSON.parse(seed.events('conversation.item.create')[2].items[0].content[0].text);
      assert.equal(out3.status,'unavailable');

      client.send({type:'stop'});assert.equal((await client.wait(e=>e.type==='ended')).closed,true);
    });
});
