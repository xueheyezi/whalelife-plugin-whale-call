/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { temporaryDirectory } from './temporary-directory.ts';
import { fakeMedia, until } from './fake-media.mjs';
import { fakeBridge } from './fake-bridge.mjs';
import { fakeSeed, asr, tts, sample } from './fake-seed.mjs';
import { profile, messages, speak } from './persona-fixture.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { output } from '../scripts/build.mjs';

if (!process.env.WHALELIFE_ROOT) throw Error('请将 WHALELIFE_ROOT 指向已有的 WhaleLife 源码目录');
const host = resolve(process.env.WHALELIFE_ROOT);
const fromHost = name => import(pathToFileURL(join(host, 'core', name + '.ts')).href);

test('按宿主导出的真实类型检查发布入口', async () => {
  const pkg = JSON.parse(await readFile(join(host, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'whalelife');
  const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile).config;
  config.compilerOptions.paths.whalelife = [resolve(host, pkg.exports)];
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, process.cwd());
  const program = ts.createProgram([join(output, 'index.ts')], parsed.options);
  const errors = ts.getPreEmitDiagnostics(program).filter(d => !d.file || d.file.fileName.startsWith(output));
  assert.equal(errors.length, 0, errors.map(e => ts.flattenDiagnosticMessageText(e.messageText, '\n')).join('\n'));
});

async function withHost(t, bridge, verify) {
  const { Runtime } = await fromHost('runtime');
  const { PluginWebRegistry } = await fromHost('plugin-web');
  const root = await temporaryDirectory(t);
  await cp(output, join(root, 'plugins', 'whale-call'), {recursive:true});
  if (bridge) {
    const data = join(root, 'plugins', 'whale-call', 'data');
    await mkdir(data);
    if (bridge.binding) await writeFile(join(data,'call.json'),JSON.stringify(bridge.binding));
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
      // Only the disposable host copy points to a loopback server. Production has no URL override.
      const source=join(data,'..','src','seed.ts');
      const code=await readFile(source,'utf8');
      const target='wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
      assert.match(bridge.seed.url,/^ws:\/\/127\.0\.0\.1:\d+\/voice$/);
      assert.equal(code.split(target).length,2);
      const local=code.replace(target,bridge.seed.url);
      assert.ok(!local.includes('wss://'));
      await writeFile(source,local);
      await writeFile(join(data,'realtime.json'),JSON.stringify({enabled:true,provider:'seeduplex'}));
      await writeFile(join(data,'realtime.key'),bridge.seed.key);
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
    const memory=new Memory(join(root,'memory'),logger);
    await memory.init();
    await memory.saveSessionMeta('demo-session',{});
    memory.engine=new MemoryEngine(memory);
    if (bridge?.fixtures) for (const row of bridge.fixtures) await memory.appendEvent(row);
    const context=async(id,persona)=>{
      assert.equal(id,'demo-session');
      assert.equal(persona,'demo-persona');
      if (bridge?.onContext) await bridge.onContext();
      return {id,persona:'小潮',policy:{history_enabled:bridge?.history!==false},available_messages:8};
    };
    await runtime.builtin('memory',memory);
    await runtime.builtin('sessions', { plugin: () => ({ list: async () => [{ id: 'demo-session' }], context }) });
    await runtime.builtin('personas', { list: () => [{ id:'demo-persona',name:'小潮',model:null }] });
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
    await verify(base,memory);
    await runtime.stop('whale-call');
    if (bridge?.afterStop) await bridge.afterStop();
    assert.equal(routes.pages().length, 0);
    assert.equal((await fetch(base + 'diagnose',{method:'POST'})).status, 404);
    assert.equal((await fetch(base + 'settings')).status, 404);
    assert.equal((await fetch(base + 'state',{method:'POST'})).status, 404);
    assert.equal((await fetch(base + 'action',{method:'POST'})).status, 404);
  } finally {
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
    const browser = await chromium.launch({channel:'chrome',headless:true});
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
    const browser=await chromium.launch({channel:'chrome',headless:true});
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
    const browser=await chromium.launch({channel:'chrome',headless:true});
    try {
      const page=await browser.newPage({viewport:{width:320,height:568}});
      page.setDefaultTimeout(4500);
      await page.route('**/*',route=>route.request().url().startsWith(base)?route.continue():route.abort());
      await page.goto(base+'settings');
      await page.getByText('等待打开小窗',{exact:true}).waitFor();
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
    const browser=await chromium.launch({channel:'chrome',headless:true});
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
    const browser=await chromium.launch({channel:'chrome',headless:true});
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
    const browser=await chromium.launch({channel:'chrome',headless:true});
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
