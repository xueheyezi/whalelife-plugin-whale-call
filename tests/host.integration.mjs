/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { cp, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { temporaryDirectory } from './temporary-directory.ts';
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

test('临时宿主通过 loadPath 加载插件，检查设置页、请求边界与停用清理', {timeout: 35000}, async t => {
  const { Runtime } = await fromHost('runtime');
  const { PluginWebRegistry } = await fromHost('plugin-web');
  const root = await temporaryDirectory(t);
  await cp(output, join(root, 'plugins', 'whale-call'), {recursive:true});
  const logger = { secrets: [], log() {}, debug() {}, info() {}, warn() {}, error() {} };
  const runtime = new Runtime(root, logger);
  const routes = new PluginWebRegistry();
  const server = createServer(async (req, res) => {
    try {
      if (!await routes.serve(req.method, req.url, req, res)) res.writeHead(404).end();
    } catch { res.writeHead(500).end(); }
  });
  try {
    await runtime.builtin('web', { registerPlugin: routes.register.bind(routes) });
    await runtime.bus.start();
    await runtime.loadPath('whale-call');
    const entry = runtime.list().find(item => item.id === 'whale-call');
    assert.equal(entry?.status, 'active', entry?.error);
    assert.equal(routes.pages().length, 1);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/plugins/whale-call/';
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
    await runtime.stop('whale-call');
    assert.equal(routes.pages().length, 0);
    assert.equal((await post()).status, 404);
    assert.equal((await fetch(base + 'settings')).status, 404);
  } finally {
    server.close();
    server.closeAllConnections();
    runtime.beginClose();
    await routes.close();
    await runtime.bus.stop();
  }
});
