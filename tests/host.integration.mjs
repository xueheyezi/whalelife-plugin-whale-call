/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { cp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { temporaryDirectory } from './temporary-directory.ts';
import { fakeMedia, until } from './fake-media.mjs';
import { fakeBridge } from './fake-bridge.mjs';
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
    await writeFile(join(data,'call.json'), JSON.stringify(bridge.binding));
    await writeFile(join(data,'control.token'), bridge.token);
    if (bridge.media) {
      const {token,...settings} = bridge.media.config;
      await writeFile(join(data,'media.json'), JSON.stringify(settings));
      await writeFile(join(data,'media.token'),token);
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
    await runtime.builtin('sessions', { plugin: () => ({ list: async () => [{ id: 'demo-session' }] }) });
    await runtime.builtin('personas', { list: () => [{ id:'demo-persona' }] });
    await runtime.builtin('web', { registerPlugin: routes.register.bind(routes) });
    await runtime.bus.start();
    await runtime.loadPath('whale-call');
    const entry = runtime.list().find(item => item.id === 'whale-call');
    assert.equal(entry?.status, 'active', entry?.error);
    assert.equal(routes.pages().length, 1);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/plugins/whale-call/';
    await verify(base);
    await runtime.stop('whale-call');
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
    assert.match(await page.text(), /检查通话环境/);
    const post = body => fetch(base + 'diagnose', {method:'POST', body});
    assert.equal((await post('ignored')).status, 400);
    const result = await post();
    assert.equal(result.status, process.platform === 'win32' && process.arch === 'x64' ? 200 : 503);
    if (result.ok) {
      const json = await result.json();
      assert.equal(json.callVerified, false);
      assert.equal(json.checks.length, 2);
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
      assert.equal(f.writes.length,20);
      assert.ok(!JSON.stringify(await page.content()).includes(f.config.token));
    } finally {
      clearInterval(timer);
      await browser.close();
    }
  });
});
