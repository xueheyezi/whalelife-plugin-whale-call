/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Media, AudioState } from './media.ts';
import type { Delivery } from './delivery.ts';
import type { PersonaPlan, PersonaState, Prepared } from './persona.ts';
import { profile } from './diagnostics.ts';
import { nativeRoutes } from './routes.ts';
import { IdentityError, inspect, record, submit, type Action, type Options } from './bridge.ts';

export type Binding = {
  selfId: string; peerId: string; sessionId: string; personaId: string;
  port: number; allowDial: boolean; autoAnswer: boolean;
};

export function parseBinding(value: unknown): Binding | null {
  const data = record(value);
  if (data.enabled !== true) return null;
  const { selfId, peerId, sessionId, personaId, port = 6110 } = data;
  if (typeof selfId !== 'string' || typeof peerId !== 'string' || selfId === peerId ||
      ![selfId, peerId].every(id => /^[1-9]\d{4,15}$/.test(id)) ||
      typeof sessionId !== 'string' || typeof personaId !== 'string' ||
      ![sessionId, personaId].every(id => id.trim() && id === id.trim() && id.length <= 128) ||
      typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw Error('通话绑定无效');
  }
  return { selfId, peerId, sessionId, personaId, port, allowDial: data.allowDial === true, autoAnswer: data.autoAnswer === true };
}

type Observation = Awaited<ReturnType<typeof inspect>>;
export const audioActions=['tone','clear','voiceStart','voiceContext','voiceStop'] as const;
export type AudioAction=typeof audioActions[number];
type Pending = { action: Action; key: string };
type Host = {
  media?: Media;
  persona?: PersonaPlan|'invalid';
  validateBinding: () => Promise<boolean>;
  persist: (pending: Pending | null) => Promise<void>;
};
export type View = {
  phase: string; revision: string; actions: Action[]; message: string;
  audio?: AudioState;
  persona?: PersonaState|{phase:'invalid'};
  peer?: string; autoAnswer?: boolean;
};
type Current = { id: string; phase: string; actions: Action[]; authorized: boolean };
const incoming = ['ringing','accepting','accepted'];
const outgoing = ['dialing','calling'];
const shared = ['connected','ending','rejecting','error'];

function current({ state, supported }: Observation, binding: Binding): Current {
  const blocked = { id: '', phase: 'unmanaged', actions: [], authorized: false };
  const idle = (id: string, phase: string): Current => ({
    id, phase, authorized: false, actions: binding.allowDial && supported.includes('dial') ? ['dial'] : [],
  });
  if (state.call === null) return idle('', 'idle');
  const c = record(state.call);
  if (typeof c.id !== 'string' || !c.id || c.id.length > 128 || typeof c.phase !== 'string') throw Error('通话状态不完整');
  const { id, phase } = c;
  const uncertain = c.nativeTeardownUnknown === true || c.nativeAckTimedOut === true;
  if ((phase === 'ended' || phase === 'error') && !uncertain) return idle(id, phase);
  const inbound = c.direction === 'incoming';
  if (c.kind !== 'private' || c.media !== 'audio' || (!inbound && c.direction !== 'outgoing') ||
      c.peerUin !== binding.peerId || (inbound && c.callerUin !== binding.peerId) ||
      c.peerIdentitySource !== (inbound ? 'native-invite' : 'verified-dial') ||
      !(shared.includes(phase) || (inbound ? incoming : outgoing).includes(phase))) {
    return { ...blocked, id };
  }
  const allowed: Action[] = [];
  if (!uncertain && phase === 'ringing' && c.acceptReady === true) allowed.push('accept', 'reject');
  if (['connected','accepted','calling'].includes(phase) || uncertain) allowed.push('hangup');
  return { id, phase: uncertain ? 'uncertain' : phase, authorized: true, actions: allowed.filter(a => supported.includes(a)) };
}

export function restorePending(value: unknown): Pending | null {
  const data = record(value);
  if (!Object.keys(data).length) return null;
  if (typeof data.key !== 'string' || !/^[a-f0-9]{64}$/.test(data.key) ||
      !['dial','hangup','accept','reject'].includes(String(data.action)) || typeof data.action !== 'string') {
    throw Error('上次操作待核对');
  }
  return { action: data.action as Action, key: data.key };
}

function digest(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// Single owner for the bridge. UI sees a rotating revision, never call IDs, token or full account IDs.
export class CallControl {
  private binding: Binding;
  private options: Options;
  private host: Host;
  private boot?: string;
  private hostBoot?: string;
  private seq = -1;
  private signature = '';
  private revision: string = randomUUID();
  private pending: Pending | null;
  private submitted = false;
  private locked = false;
  private running?: Promise<void>;
  private mediaKey?: string;
  private firstCall?: string;
  private incoming?: {boot:string;call:string;direction:'incoming'};
  private missedCheck?: string;
  private view: View = { phase: 'starting', revision: '', actions: [], message: '正在核对控制桥。' };

  constructor(binding: Binding, token: string, signal: AbortSignal, host: Host, pending: Pending | null = null) {
    this.binding = binding;
    this.options = { token, port: binding.port, selfId: binding.selfId, signal };
    this.host = host;
    this.pending = pending;
  }

  status(): View {
    if (this.options.signal?.aborted) return {phase:'stopped', revision:'', actions:[], message:'插件已停用。'};
    const copy = structuredClone(this.view);
    if (this.host.media) copy.audio=this.host.media.status();
    if (this.host.persona) copy.persona=this.host.persona==='invalid' ? {phase:'invalid'} : this.host.persona.status();
    return copy;
  }

  private fail(phase: string, message: string) {
    this.host.media?.sync(null);
    this.mediaKey=undefined;
    this.signature = '';
    this.view = { phase, message, actions: [], revision: '' };
  }

  private async observe() {
    const obs = await inspect(this.options, true);
    const { eventSeq, host } = obs.state;
    const media = host ? record(host) : null;
    const hostId = media?.bootId;
    const ready = media?.ready === true && typeof hostId === 'string' && hostId.length > 0 &&
      media.nativeProfile && record(media.nativeProfile).id === `qq-win32-${profile.version}-x64`;
    const lines=nativeRoutes(media?.audioRouting);
    const routeReady=ready && media?.routeReady===true && lines &&
      (!this.host.media || this.host.media.matches(lines));
    if (!ready) obs.supported = [];
    else if (!routeReady) obs.supported = obs.supported.filter(a => a !== 'accept' && a !== 'dial');
    if (!Number.isSafeInteger(eventSeq) || Number(eventSeq) < 0) throw Error('缺少事件序号');
    if ((this.boot && this.boot !== obs.boot) || (this.hostBoot && hostId && this.hostBoot !== hostId) ||
        Number(eventSeq) < this.seq) throw new IdentityError('桥接实例改变');
    this.boot = obs.boot;
    if (typeof hostId === 'string' && hostId) this.hostBoot = hostId;
    this.seq = Number(eventSeq);
    const call = current(obs, this.binding);
    // Never auto-answer a call already present when monitoring started or resumed.
    this.firstCall ??= call.id;
    const key = digest(obs.boot, call.id);
    this.incoming=call.authorized && call.phase==='ringing'
      ? {boot:obs.boot,call:call.id,direction:'incoming'} : undefined;
    const terminal = call.phase === 'ended' || call.phase === 'error';
    if (this.pending) {
      const { action, key: last } = this.pending;
      const completed = action === 'dial'
        ? key !== last && call.authorized && record(obs.state.call).direction === 'outgoing'
        : key === last && (terminal ||
          (action === 'accept' && ['accepted','connected'].includes(call.phase)));
      if (completed) {
        await this.save(null);
      } else if (terminal && action === 'dial' && key !== last &&
          record(obs.state.call).peerUin === this.binding.peerId && record(obs.state.call).direction === 'outgoing') {
        await this.save(null);
      }
    }
    if (this.pending) {
      call.actions = call.actions.filter(a => a === 'hangup' && this.pending?.action !== 'hangup' && this.pending?.key === key);
    }
    if (this.host.media) {
      if (call.authorized && call.phase==='connected' && routeReady && !this.pending) {
        if (this.mediaKey!==key) {
          this.host.media.sync(null);
          if (!await this.host.validateBinding()) throw new IdentityError('绑定失效');
          this.options.signal!.throwIfAborted();
          const direction = record(obs.state.call).direction === 'incoming' ? 'incoming' : 'outgoing';
          this.host.media.sync({boot:obs.boot,call:call.id,direction});
          this.mediaKey=key;
        }
      } else {
        this.host.media.sync(null);
        this.mediaKey=undefined;
      }
    }
    const signature = JSON.stringify([key, call.phase, call.actions, this.pending, this.mediaKey]);
    if (signature !== this.signature) this.revision = randomUUID();
    this.signature = signature;
    if (this.revision!==this.missedCheck) this.missedCheck=undefined;
    const message = this.pending ? this.submitted
      ? '指令已提交，等待 QQ 确认。' : '上次操作结果待核对，已暂停重复操作。请查看 QQ 客户端。'
      : !ready ? '等待已核对版本的 Windows QQ 音视频服务就绪。'
      : call.phase === 'unmanaged' ? '未确认是绑定好友的私聊语音，不会操作。'
      : call.phase === 'uncertain' ? 'QQ 尚未确认连接或结束，请核对客户端。'
      : !routeReady ? '请核对 QQ 音视频服务的两条虚拟线路及收发方向。已暂停拨号和接听。'
      : this.missedCheck ? '媒体桥未确认账号、通话或音频能力。请核对后手动重试。'
      : !call.actions.length && ['idle','ended','ringing'].includes(call.phase)
        ? '暂无可用操作，请核对授权开关、音频路由和控制桥能力。' : '';
    this.view = { phase: call.phase, actions: call.actions, revision: this.revision, message,
      peer: '••••' + this.binding.peerId.slice(-4), autoAnswer: this.binding.autoAnswer };
    return { call, key };
  }

  private async save(pending: Pending | null) {
    try { await this.host.persist(pending); }
    catch { throw new IdentityError('无法保存控制状态'); }
    this.pending = pending;
    this.submitted = false;
  }

  private async execute(action: Action, revision: string, request?: AbortSignal) {
    const signal = this.options.signal!;
    if (request?.aborted || !revision || revision !== this.view.revision || !this.view.actions.includes(action)) return false;
    if ((action === 'accept' || action === 'dial') && !await this.host.validateBinding()) {
      throw new IdentityError('会话或人格已不可用');
    }
    if (this.host.media && (action==='accept' || action==='dial')) {
      const incoming=action==='accept' ? this.incoming : undefined;
      const active=request ? AbortSignal.any([request,signal]) : signal;
      if ((action==='accept' && !incoming) || !await this.host.media.available(active,incoming)) {
        if (!active.aborted) {
          this.missedCheck=revision;
          this.view.message='媒体桥未确认账号、通话或音频能力。请核对后手动重试。';
          if (incoming) this.firstCall=incoming.call;
        }
        return false;
      }
      this.missedCheck=undefined;
    }
    const { call, key } = await this.observe();
    if (request?.aborted || revision !== this.view.revision || !call.actions.includes(action)) return false;
    signal.throwIfAborted();
    const requestId = action === 'dial' ? randomUUID() : digest(key, action);
    const target = action === 'dial' ? this.binding.peerId : call.id;
    // Write the guard first. A crash or timeout must never trigger automatic redial.
    const previous = this.pending;
    await this.save({ action, key });
    signal.throwIfAborted();
    if (request?.aborted) {
      await this.save(previous);
      return false;
    }
    this.fail('submitting', '正在提交，请勿重复操作。');
    this.submitted = await submit(this.options, { action, requestId, target }) === 'submitted';
    signal.throwIfAborted();
    await this.observe();
    return true;
  }

  private async run(work: () => Promise<void>) {
    if (this.locked || this.options.signal?.aborted) return;
    if (this.running) return this.running;
    this.running = work().catch(error => {
      if (error instanceof IdentityError) {
        this.locked = true;
        this.fail('locked', '账号、实例、绑定或本地状态异常。请核对并重新加载插件。');
      } else {
        this.firstCall = undefined;
        this.fail('offline', '控制桥不可用，正在等待恢复。请核对本机服务和令牌。');
      }
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  poll() {
    return this.run(async () => {
      const { call } = await this.observe();
      if (this.binding.autoAnswer && call.id !== this.firstCall && call.actions.includes('accept')) {
        await this.execute('accept', this.view.revision);
      }
    });
  }

  async audioAction(action: AudioAction, revision: string, request: AbortSignal, delivery?:Delivery) {
    // Local mute and cancellation must never wait behind an HTTP status poll.
    if (action==='voiceStop' || action==='clear') {
      const media=this.host.media;
      const allowed=!this.options.signal?.aborted && !request.aborted && revision &&
        revision===this.view.revision && this.view.phase==='connected';
      const attempted=!!(media && allowed && (action==='voiceStop' ? media.stopVoice() : media.interrupt()));
      if (attempted && action==='voiceStop') this.view.revision=this.revision=randomUUID();
      return {attempted,view:this.status()};
    }
    let attempted = false;
    let prepared:Prepared|undefined;
    const plan=this.host.persona;
    const denied=()=>({attempted:false,view:this.status()});
    if (action==='voiceStart' && plan) return denied();
    if (action==='voiceContext') {
      if (!plan || plan==='invalid' || !this.host.media?.canStartVoice() || request.aborted ||
          this.view.phase!=='connected' || !revision || this.view.revision!==revision) return denied();
      // Never hold the call-control lock during host memory I/O. Recheck the
      // live route and revision after the read, before opening the cloud socket.
      const signal=AbortSignal.any([request,this.options.signal!,AbortSignal.timeout(5000)]);
      if (signal.aborted) return denied();
      prepared=await Promise.race([plan.prepare(signal),new Promise<undefined>(resolve=>{
        signal.addEventListener('abort',()=>resolve(undefined),{once:true});
      })]);
      if (!prepared || signal.aborted) return denied();
    }
    if (this.running) await this.running;
    await this.run(async () => {
      if (!this.host.media || request.aborted || !revision || revision!==this.view.revision) return;
      if (action!=='tone' && !await this.host.validateBinding()) throw new IdentityError('绑定失效');
      await this.observe();
      this.options.signal!.throwIfAborted();
      if (request.aborted || revision!==this.view.revision || this.view.phase!=='connected') return;
      attempted = action==='tone' ? this.host.media.testTone() : this.host.media.startVoice(prepared,delivery);
      if (attempted && action!=='tone') this.view.revision=this.revision=randomUUID();
    });
    return { attempted, view:this.status() };
  }

  async act(action: Action, revision: string, request?: AbortSignal) {
    if (this.running) await this.running;
    let attempted = false;
    await this.run(async () => { attempted = await this.execute(action, revision, request); });
    return { attempted, view: this.status() };
  }
}
