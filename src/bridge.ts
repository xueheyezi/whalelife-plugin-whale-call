/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { get, type IncomingMessage } from 'node:http';
import { once } from 'node:events';

type Options = { token: string; selfId: string; port?: number; signal?: AbortSignal };
type Route = '/v1/status' | '/v1/capabilities';
const actions = ['accept', 'reject', 'hangup', 'dial'] as const;
type Action = typeof actions[number];
const limit = 128 * 1024;

function record(value: unknown): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== 'object') throw Error('响应格式不符');
  return value as Record<string, unknown>;
}

async function read(route: Route, token: string, port: number, signal: AbortSignal) {
  // No redirects, cookies, proxy discovery or user-supplied URL.
  const request = get({
    hostname: '127.0.0.1', port, path: route, agent: false, signal,
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
  });
  try {
    const [response] = await once(request, 'response') as [IncomingMessage];
    if (response.statusCode !== 200) throw Error('控制桥请求失败');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) throw Error('响应超限');
      chunks.push(chunk);
    }
    const envelope = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (envelope.ok !== true) throw Error('控制桥未就绪');
    return record(envelope.data);
  } finally {
    request.destroy();
  }
}

function verifyIdentity(data: Record<string, unknown>, selfId: string) {
  const id = data.selfId;
  if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || String(id) !== selfId) {
    throw Error('桥接账号不匹配');
  }
  if (typeof data.bootId !== 'string' || !data.bootId.trim() || data.bootId.length > 100) {
    throw Error('缺少有效的控制桥启动标识');
  }
  return data.bootId;
}

/** Reads only the control plane. Capabilities are not proof of working audio or a connected call. */
export async function checkBridge({ token, selfId, port = 6110, signal }: Options) {
  if (!/^[\x21-\x7e]{32,512}$/.test(token) || !/^[1-9]\d{4,15}$/.test(selfId) ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw Error('控制桥参数无效');
  const timeout = AbortSignal.timeout(4000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const query = async (route: Route) => {
    active.throwIfAborted();
    try {
      return await read(route, token, port, active);
    } catch {
      active.throwIfAborted();
      // Never print raw transport exceptions, platform identity, tokens or remote error bodies.
      throw Error('无法读取本机控制桥，请检查连接、鉴权及响应格式');
    }
  };
  const boot = verifyIdentity(await query('/v1/status'), selfId);
  const caps = await query('/v1/capabilities');
  if (verifyIdentity(caps, selfId) !== boot) throw Error('控制桥在检查期间重启，请重新检查');
  const reported = record(caps.capabilities);
  const supported: Action[] = [];
  for (const action of actions) {
    const item = reported['private.' + action];
    if (item && record(item).status === 'supported') supported.push(action);
  }
  active.throwIfAborted();
  return { supported, callVerified: false };
}
