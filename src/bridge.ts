/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { once } from 'node:events';

export type Options = { token: string; selfId: string; port?: number; signal?: AbortSignal };
type Route = '/v1/status' | '/v1/capabilities';
export const actions = ['accept', 'reject', 'hangup', 'dial'] as const;
export type Action = typeof actions[number];
const limit = 128 * 1024;

export function record(value: unknown): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== 'object') throw Error('响应格式不符');
  return value as Record<string, unknown>;
}

async function exchange(route: Route | `/v1/calls/${Action}`, token: string, port: number,
  signal: AbortSignal, body?: string) {
  signal.throwIfAborted();
  const request = httpRequest({
    hostname: '127.0.0.1', port, path: route, agent: false, signal,
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) },
  });
  try {
    const incoming = once(request, 'response');
    request.end(body);
    const [response] = await incoming as [IncomingMessage];
    if (response.statusCode !== 200 && !(body && response.statusCode === 202)) throw Error('控制桥请求失败');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) throw Error('响应超限');
      chunks.push(chunk);
    }
    const envelope = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (envelope.ok !== true || (envelope.protocolVersion !== undefined && envelope.protocolVersion !== 1)) throw Error('控制桥未就绪');
    return record(envelope.data);
  } finally {
    request.destroy();
  }
}

export class IdentityError extends Error {}

function verifyIdentity(data: Record<string, unknown>, selfId: string) {
  const id = data.selfId;
  if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || String(id) !== selfId) {
    throw new IdentityError('桥接账号不匹配');
  }
  if (typeof data.bootId !== 'string' || !data.bootId.trim() || data.bootId.length > 100) {
    throw new IdentityError('缺少有效的控制桥启动标识');
  }
  return data.bootId;
}

function validate({ token, selfId, port = 6110 }: Options) {
  if (!/^[\x21-\x7e]{32,512}$/.test(token) || !/^[1-9]\d{4,15}$/.test(selfId) ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw Error('控制桥参数无效');
}

export async function inspect(options: Options, freshCall = false) {
  validate(options);
  const { token, selfId, port = 6110, signal } = options;
  const timeout = AbortSignal.timeout(4000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const query = async (route: Route) => {
    active.throwIfAborted();
    try {
      return await exchange(route, token, port, active);
    } catch {
      active.throwIfAborted();
      // Never print raw transport exceptions, platform identity, tokens or remote error bodies.
      throw Error('无法读取本机控制桥，请检查连接、鉴权及响应格式');
    }
  };
  // For live control, read the current call last, after the bridge's device probe.
  const first = await query(freshCall ? '/v1/capabilities' : '/v1/status');
  const boot = verifyIdentity(first, selfId);
  const second = await query(freshCall ? '/v1/status' : '/v1/capabilities');
  if (verifyIdentity(second, selfId) !== boot) throw new IdentityError('控制桥在检查期间重启，请重新检查');
  const [caps, state] = freshCall ? [first, second] : [second, first];
  const reported = record(caps.capabilities);
  const supported: Action[] = [];
  for (const action of actions) {
    const item = reported['private.' + action];
    if (item && record(item).status === 'supported') supported.push(action);
  }
  active.throwIfAborted();
  return { boot, state, supported };
}

export async function checkBridge(options: Options) {
  const { supported } = await inspect(options);
  return { supported, callVerified: false };
}

export type Command = { action: Action; requestId: string; target: string };
export async function submit(options: Options, { action, requestId, target }: Command) {
  validate(options);
  if (!actions.includes(action)) throw Error('无效操作');
  const signal = AbortSignal.any([AbortSignal.timeout(5500), ...(options.signal ? [options.signal] : [])]);
  const body = action === 'dial' ? { peerUin: target, media: 'audio', requestId } : { callId: target, requestId };
  try {
    const receipt = await exchange(`/v1/calls/${action}`, options.token, options.port ?? 6110, signal, JSON.stringify(body));
    if (receipt.operation === action && receipt.requestId === requestId &&
        typeof receipt.callId === 'string' && receipt.callId.length > 0 && receipt.callId.length <= 128 &&
        (action === 'dial' || receipt.callId === target) &&
        (receipt.status === 'submitted' || receipt.status === 'confirmed')) return 'submitted';
  } catch {
    // The command might have reached QQ even if the response was lost. Never retry here.
  }
  return 'unknown';
}
