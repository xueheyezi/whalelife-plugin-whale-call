/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { checkBridge } from '../src/bridge.ts';

const settings = { token: 'test-only-'.repeat(4), selfId: '123456789' };
const identity = { selfId: 123456789, bootId: 'boot-a' };
const response = (data: unknown) => JSON.stringify({ok:true, data});

async function fixture(t: TestContext, handler: RequestListener) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    if (req.headers.authorization !== 'Bearer ' + settings.token) return res.writeHead(401).end();
    handler(req, res);
  });
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { options: { ...settings, port: address.port }, requests };
}

test('只发两个只读请求，仅保留明确支持的私聊能力', async t => {
  const { options, requests } = await fixture(t, (req, res) => {
    const capabilities = { 'private.accept': {status:'supported'}, 'private.dial': {status:'unknown'},
      'private.hangup': {status:'supported'}, 'group.join': {status:'supported'} };
    res.end(response(req.url === '/v1/status' ? identity : { ...identity, selfId: settings.selfId, capabilities }));
  });
  const result = await checkBridge(options);
  assert.deepEqual(result, { supported:['accept','hangup'], callVerified:false });
  assert.deepEqual(requests, ['GET /v1/status','GET /v1/capabilities']);
});

test('登录账号不一致立即退出，错误不含账号', async t => {
  const {options, requests} = await fixture(t, (_req, res) => res.end(response(identity)));
  await assert.rejects(checkBridge({...options, selfId:'987654321'}), {message:'桥接账号不匹配'});
  assert.deepEqual(requests, ['GET /v1/status']);
});

test('两次读取之间换号或重启均拒绝结果', async t => {
  let override: object = {bootId:'boot-b'};
  const {options} = await fixture(t, (req, res) => res.end(response(req.url === '/v1/status'
    ? identity : {...identity, ...override, capabilities:{}})));
  await assert.rejects(checkBridge(options), /重启/);
  override = {selfId:'987654321'};
  await assert.rejects(checkBridge(options), /账号不匹配/);
});

test('拒绝重定向、敏感错误正文、非法 JSON 和过大响应', async t => {
  const {options, requests} = await fixture(t, (_req, res) => {
    switch (requests.length) {
      case 1: return res.writeHead(302, {Location:'/elsewhere'}).end();
      case 2: return res.writeHead(401).end(settings.token);
      case 3: return res.end('private invalid content');
      default: return res.end(response({...identity, pad:'a'.repeat(140000)}));
    }
  });
  for (let i = 0; i < 4; i++) await assert.rejects(checkBridge(options),
    {message:'无法读取本机控制桥，请检查连接、鉴权及响应格式'});
  assert.deepEqual(requests, Array(4).fill('GET /v1/status'));
});

test('已收到响应头时仍可取消，不残留未处理的网络错误', async t => {
  const controller = new AbortController();
  const {options} = await fixture(t, (_req, res) => {
    res.writeHead(200);
    res.write('{"ok":true,');
    const timer = setTimeout(() => controller.abort(), 40);
    t.after(() => clearTimeout(timer));
  });
  await assert.rejects(checkBridge({...options, signal:controller.signal}), {name:'AbortError'});
});

test('参数缺失、预取消时不访问桥，等待中可以立即取消', async t => {
  const controller = new AbortController();
  const {options, requests} = await fixture(t, () => controller.abort());
  await assert.rejects(checkBridge({...options, token:'short'}), /参数无效/);
  await assert.rejects(checkBridge({...options, signal:AbortSignal.abort()}), {name:'AbortError'});
  assert.deepEqual(requests, []);
  await assert.rejects(checkBridge({...options, signal:controller.signal}), {name:'AbortError'});
  assert.deepEqual(requests, ['GET /v1/status']);
});
