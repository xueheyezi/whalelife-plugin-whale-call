/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from 'node:crypto';
import { get } from 'node:http';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { record } from './bridge.ts';
import { endpoint, lineNames, type Lines } from './routes.ts';
import { Realtime, voiceState, type VoiceState } from './realtime.ts';
import type { SeedOptions } from './seed.ts';
import type { Prepared } from './persona.ts';
import type { Receipt } from './played.ts';
import { defaults, type Delivery } from './delivery.ts';
import { bytes, createEchoFilter, format, frameMs, probeFrame, rmsDb, type EchoFilter } from './pcm.ts';

export type MediaOptions = { port: number; receiveLine: string; sendLine: string; token: string };
export type Target = { boot: string; call: string; direction: 'incoming' | 'outgoing' };
export type AudioState = {
  phase: 'waiting' | 'checking' | 'ready' | 'blocked' | 'offline';
  received: number; sent: number; played: number; gaps: number;
  inputDb: number; outputDb: number; pendingMs: number; testing: boolean;
  playbackP95Ms:number|null; clearAckMs:number|null;
  voice?: VoiceState;
  delivery?:Delivery;
};
const initial = (): AudioState => ({ phase:'waiting', received:0, sent:0, played:0, gaps:0,
  inputDb:-90, outputDb:-90, pendingMs:0, testing:false, playbackP95Ms:null, clearAckMs:null });
export function mediaOptions(raw: unknown, token: string, controlPort: number): MediaOptions {
  const { port = 6120, receiveLine, sendLine } = record(raw);
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535 || port===controlPort ||
      typeof receiveLine !== 'string' || typeof sendLine !== 'string' || receiveLine === sendLine ||
      !lineNames.test(receiveLine) || !lineNames.test(sendLine) || !/^[\x21-\x7e]{32,512}$/.test(token)) {
    throw Error('媒体桥端口、令牌或收发线路无效');
  }
  return { port, receiveLine, sendLine, token };
}

// The Windows worker identifies a device as base64url(JSON([host API, full name])).
export function checkRoutes(data: unknown, options: MediaOptions) {
  const {inputDevice,outputDevice} = record(data);
  function line(id: unknown, side: 'INPUT'|'OUTPUT') {
    if (typeof id !== 'string' || !/^pa:[\w-]{1,1024}$/.test(id)) return null;
    const pair = JSON.parse(Buffer.from(id.slice(3),'base64url').toString('utf8'));
    if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== 'Windows WASAPI' || typeof pair[1] !== 'string') return null;
    return endpoint(pair[1],side);
  }
  return line(inputDevice,'OUTPUT') === options.receiveLine && line(outputDevice,'INPUT') === options.sendLine;
}

function validFormat(value: unknown) {
  const f = record(value);
  return f.encoding === format.encoding && f.sampleRate === format.sampleRate && f.channels === format.channels;
}

class MediaUnavailable extends Error {}

async function preflight(options: MediaOptions, signal: AbortSignal) {
  const req = get({hostname:'127.0.0.1',port:options.port,path:'/v1/status',agent:false,
    headers:{ Authorization:'Bearer '+options.token },signal:AbortSignal.any([signal,AbortSignal.timeout(1800)])});
  try {
    const [res] = await once(req,'response');
    if (res.statusCode!==200) throw Error();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res) {
      size+=chunk.length;
      if (size>256*1024) throw Error();
      chunks.push(chunk);
    }
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } finally { req.destroy(); }
}

type PendingFrame = { pcm: Buffer; referenced: boolean; created: number; ack?:Receipt };
type Packet = Record<string, unknown>;
type Session = {
  target: Target; abort: AbortController; socket?: WebSocket; filter?: EchoFilter;
  callId: string; hello: boolean; routes: boolean; lastSeq: number; lastReceive: number;
  requests: Map<string, { op: string; created: number; cleared?:()=>void }>; frames: Map<string,PendingFrame>;
  playbackTimes:number[];
  reference: Buffer[]; clearing: boolean; monitor?: NodeJS.Timeout; tone?: NodeJS.Timeout;
};

export class Media {
  private options: MediaOptions;
  private selfId: string;
  private peerId: string;
  private capture: (clean: Buffer) => void;
  private voiceOptions?: SeedOptions | 'invalid';
  private voice?: Realtime;
  private session?: Session;
  private stats = initial();
  private closed = false;

  constructor(options: MediaOptions, selfId: string, peerId: string, capture: (clean: Buffer) => void = () => {},
      voiceOptions?: SeedOptions | 'invalid') {
    this.options=options;
    this.selfId=selfId;
    this.peerId=peerId;
    this.capture=capture;
    this.voiceOptions=voiceOptions;
  }

  status(): AudioState {
    const copy={...this.stats};
    const times=this.session?.playbackTimes;
    if (times?.length) {
      copy.playbackP95Ms=Math.round([...times].sort((a,b)=>a-b)[Math.ceil(times.length*.95)-1]);
    }
    if (this.voiceOptions && this.voiceOptions!=='invalid') copy.delivery={...(this.voiceOptions.delivery??defaults)};
    if (this.voiceOptions) copy.voice=this.voice?.status() ?? voiceState(this.voiceOptions==='invalid'?'invalid':'idle');
    return copy;
  }

  canStartVoice() {
    const s=this.session;
    if (!s || s.abort.signal.aborted || this.stats.phase!=='ready' || performance.now()-s.lastReceive>500 ||
        !this.voiceOptions || this.voiceOptions==='invalid' || this.voice?.status().active ||
        this.stats.testing || s.frames.size || s.clearing) return false;
    return true;
  }

  startVoice(prepared?:Prepared,delivery?:Delivery) {
    if (!this.canStartVoice() || !this.voiceOptions || this.voiceOptions==='invalid') return false;
    const options={...this.voiceOptions,delivery:delivery??this.voiceOptions.delivery};
    this.voice=new Realtime(options,{
      write:(pcm,ack)=>this.write(pcm,ack), clear:done=>this.clear(done), pending:()=>this.stats.pendingMs,
    },prepared);
    this.voice.start();
    return true;
  }

  stopVoice() { return this.voice?.stop() ?? false; }
  interrupt() { return this.voice?.status().active ? this.voice.interrupt() : this.clear(); }

  sync(target: Target | null) {
    if (this.closed) return;
    const old = this.session;
    if (old && target && old.target.boot===target.boot && old.target.call===target.call &&
        old.target.direction===target.direction) return;
    if (old) this.stop(old,'waiting');
    this.session=undefined;
    this.stats=initial();
    if (!target) return;
    const s: Session = { target, abort:new AbortController(), callId:'', hello:false, routes:false,playbackTimes:[],
      lastSeq:-1, lastReceive:performance.now(), requests:new Map(), frames:new Map(), reference:[], clearing:false };
    this.session=s;
    this.stats.phase='checking';
    void this.open(s).catch(()=>this.stop(s,'offline'));
  }

  close() { this.sync(null); this.closed=true; }

  private stop(s: Session, phase: AudioState['phase']) {
    if (s.abort.signal.aborted) return;
    s.abort.abort();
    if (this.session===s) {
      this.stopVoice();
      this.voice=undefined;
    }
    clearInterval(s.monitor);
    clearInterval(s.tone);
    if (s.clearing && s.socket?.readyState===WebSocket.OPEN) {
      // Let the final audio.clear leave the socket, even on a local hangup.
      const timer=setTimeout(()=>s.socket?.terminate(),500);
      timer.unref();
      s.socket.once('close',()=>clearTimeout(timer));
      s.socket.close();
    } else s.socket?.terminate();
    s.filter?.close();
    s.reference.length=0;
    s.requests.clear();
    s.frames.clear();
    if (this.session===s) Object.assign(this.stats,{phase,testing:false,pendingMs:0,inputDb:-90,outputDb:-90});
  }

  matches(lines:Lines) {
    return this.options.receiveLine===lines.receiveLine && this.options.sendLine===lines.sendLine;
  }

  // Read-only. Do not claim the stream or start a device while the phone is ringing.
  async available(signal:AbortSignal, incoming?:Target) {
    try {
      if (incoming) {
        await this.waitForCall(signal,incoming,'ringing');
        return true;
      }
      return this.checkStatus(await preflight(this.options,signal))
        .every(c=>c.state==='ended' || c.state==='failed');
    } catch { return false; }
  }

  private checkStatus(msg:Packet) {
    const account=record(msg.account), caps=record(msg.capabilities);
    if (msg.version!==1 || account.platform!=='onebot' || account.selfId!==this.selfId ||
        !validFormat(msg.audioFormat) || !Array.isArray(msg.calls) ||
        record(caps.receiveAudio).supported!==true || record(caps.sendAudio).supported!==true) throw Error();
    return msg.calls.map(record);
  }

  private sameCall(call:Packet, target:Target) {
    if (typeof call.id!=='string' || call.kind!=='direct' || call.targetId!==this.peerId ||
        call.direction!==target.direction || call.mediaTransition) return false;
    const prefix=target.boot+':', suffix=':'+target.call;
    return call.id.startsWith(prefix) && call.id.endsWith(suffix) &&
      /^\d+$/.test(call.id.slice(prefix.length,-suffix.length));
  }

  // KoishiRTC reconciles native call state on a separate 400 ms poll.
  // Wait only for missing/earlier phases, never across an identity or epoch change.
  private async waitForCall(signal:AbortSignal,target:Target,expected:'ringing'|'connected') {
    const active=AbortSignal.any([signal,AbortSignal.timeout(1500)]);
    let seen:string|undefined;
    for (let n=0;n<=10;n++) {
      const status=await preflight(this.options,active).catch(()=>{throw new MediaUnavailable()});
      const calls=this.checkStatus(status);
      const live=calls.filter(c=>c.state!=='ended' && c.state!=='failed');
      if (live.length>1 || calls.some(c=>this.sameCall(c,target) && (c.state==='ended' || c.state==='failed'))) break;
      const c=live[0];
      if (c) {
        if (!this.sameCall(c,target) || typeof c.id!=='string' || (seen && c.id!==seen) || c.muted!==false) break;
        if (c.state===expected) return c.id;
        if (expected==='ringing' || !(c.state==='connecting' ||
            c.state===(target.direction==='incoming'?'ringing':'dialing'))) break;
        seen=c.id;
      } else if (seen) break;
      if (n<10) await wait(90,undefined,{signal:active});
    }
    throw Error('媒体桥通话未匹配');
  }

  private verify(s: Session, msg: Packet) {
    const live=this.checkStatus(msg).filter(c=>c.state!=='ended' && c.state!=='failed');
    if (live.length!==1) throw Error();
    const call=live[0];
    if (call.state!=='connected' || !this.sameCall(call,s.target) || call.muted!==false || typeof call.id!=='string' ||
        (s.callId && s.callId!==call.id)) throw Error();
    s.callId=call.id;
  }

  private async open(s: Session) {
    try {
      s.callId=await this.waitForCall(s.abort.signal,s.target,'connected');
    } catch (error) {
      this.stop(s,error instanceof MediaUnavailable?'offline':'blocked');
      return;
    }
    if (s.abort.signal.aborted) return;
    const filter=await createEchoFilter();
    if (s.abort.signal.aborted) { filter.close(); return; }
    s.filter=filter;
    const ws=s.socket=new WebSocket(`ws://127.0.0.1:${this.options.port}/v1/stream`,{
      headers:{Authorization:'Bearer '+this.options.token}, agent:false, handshakeTimeout:1800,
      followRedirects:false, perMessageDeflate:false, maxPayload:256*1024,
    });
    ws.on('error',()=>this.stop(s,'offline'));
    ws.on('close',()=>this.stop(s,'offline'));
    ws.on('message',(data,binary)=>{
      if (s.abort.signal.aborted) return;
      try {
        if (binary) throw Error();
        this.receive(s,record(JSON.parse(data.toString())));
      } catch { this.stop(s,'blocked'); }
    });
    s.lastReceive=performance.now();
    s.monitor=setInterval(()=>{
      const now=performance.now();
      if (now-s.lastReceive>3000 || [...s.requests.values(),...s.frames.values()].some(p=>now-p.created>1800)) {
        this.stop(s,'offline');
      }
    },250);
  }

  private request(s: Session, op: string, args: Packet, cleared?:()=>void) {
    const id=randomUUID();
    if (!s.socket || s.socket.readyState!==WebSocket.OPEN || s.requests.size>=16 ||
        s.socket.bufferedAmount>16384) throw Error();
    s.requests.set(id,{ op, created:performance.now(), cleared });
    s.socket.send(JSON.stringify({type:'request',op,args,id}));
  }

  private receive(s: Session, msg: Packet) {
    if (msg.type==='hello' || msg.type==='status') {
      this.verify(s,msg);
      if (!s.hello) {
        if (msg.type!=='hello') throw Error();
        s.hello=true;
        this.request(s,'audio.routes',{});
      }
      return;
    }
    if (!s.hello || msg.type==='error') throw Error();
    if (msg.type==='call') {
      const c=record(msg.call);
      if (c.id===s.callId) {
        if (c.state!=='connected' || c.muted!==false || c.targetId!==this.peerId ||
          c.kind!=='direct' || c.direction!==s.target.direction || c.mediaTransition) throw Error();
      } else if (c.state==='connected') throw Error();
      return;
    }
    if (msg.type==='reply') {
      const id=String(msg.id), job=s.requests.get(id);
      if (!job) return;
      s.requests.delete(id);
      if (msg.ok!==true) throw Error();
      if (job.op==='audio.routes') {
        if (!checkRoutes(msg.data,this.options)) throw Error();
        s.routes=true;
      } else if (job.op==='audio.clear') {
        if (record(msg.data).cleared!==true) throw Error();
        this.stats.clearAckMs=Math.round(performance.now()-job.created);
        s.clearing=false;
        job.cleared?.();
      } else this.receipt(s,record(msg.data));
      return;
    }
    if (!s.routes) return;
    if (msg.type==='playback') { this.receipt(s,record(msg.receipt)); return; }
    if (msg.type!=='audio') return;
    const f=record(msg.frame);
    if (f.callId!==s.callId || !validFormat(f) || typeof f.sequence!=='number' ||
        !Number.isSafeInteger(f.sequence) || f.sequence<0 || !Number.isFinite(f.timestamp) ||
        typeof f.data!=='string' || f.data.length!==bytes/3*4 || !/^[A-Za-z0-9+/]+$/.test(f.data)) throw Error();
    if (f.sequence<=s.lastSeq) return;
    const seqGap=s.lastSeq>=0 && f.sequence>s.lastSeq+1;
    if (s.lastSeq>=0) this.stats.gaps+=f.sequence-s.lastSeq-1;
    s.lastSeq=f.sequence;
    s.lastReceive=performance.now();
    const clean=s.filter!.process(Buffer.from(f.data,'base64'),s.reference.shift());
    this.stats.phase='ready';
    this.stats.received++;
    this.stats.inputDb=rmsDb(clean);
    this.voice?.capture(clean,seqGap);
    this.capture(clean);
  }

  private receipt(s: Session, receipt: Packet) {
    if (receipt.callId!==s.callId || typeof receipt.id!=='string') throw Error();
    const item=s.frames.get(receipt.id);
    if (!item) return;
    if (receipt.state==='failed') throw Error();
    if (!item.referenced && (receipt.state==='playing' || receipt.state==='played')) {
      item.referenced=true;
      if (s.reference.length>=5) s.reference.shift();
      s.reference.push(item.pcm);
    }
    if (receipt.state==='played' || receipt.state==='cancelled') {
      const played=receipt.state==='played' && receipt.playedBytes===bytes;
      if (played) {
        this.stats.played++;
        if (s.playbackTimes.length>=250) s.playbackTimes.shift();
        s.playbackTimes.push(performance.now()-item.created);
      }
      s.frames.delete(receipt.id);
      item.ack?.(played);
      this.stats.pendingMs=s.frames.size*frameMs;
      if (!s.frames.size) this.stats.outputDb=-90;
    }
  }

  // No backlog outside the bridge. The producer must pace, pause or discard its current output.
  write(pcm: Buffer, ack?:Receipt) {
    const s=this.session;
    if (!s || this.stats.phase!=='ready' || s.clearing || s.frames.size>=5 || pcm.length!==bytes) return false;
    const playbackId=randomUUID();
    try {
      const created=performance.now();
      this.request(s,'audio.write',{ playbackId, callId:s.callId, frame:{
        ...format, callId:s.callId, timestamp:Date.now(), sequence:this.stats.sent, data:pcm.toString('base64'),
      } });
      s.frames.set(playbackId,{ pcm:Buffer.from(pcm), referenced:false, created, ack });
      this.stats.sent++;
      this.stats.outputDb=rmsDb(pcm);
      this.stats.pendingMs=s.frames.size*frameMs;
      return true;
    } catch { this.stop(s,'offline'); return false; }
  }

  clear(cleared?:()=>void) {
    const s=this.session;
    if (!s || this.stats.phase!=='ready' || s.clearing) return false;
    clearInterval(s.tone);
    Object.assign(this.stats,{testing:false,pendingMs:0,outputDb:-90});
    s.frames.clear();
    s.reference.length=0;
    this.stats.clearAckMs=null;
    s.clearing=true;
    try { this.request(s,'audio.clear',{callId:s.callId},cleared); return true; }
    catch { this.stop(s,'offline'); return false; }
  }

  testTone() {
    const s=this.session;
    if (!s || this.stats.phase!=='ready' || this.stats.testing || s.frames.size || s.clearing ||
        this.voice?.status().active) return false;
    this.stats.testing=true;
    let index=0;
    s.tone=setInterval(()=>{
      if (!this.write(probeFrame(index++)) || index===20) {
        clearInterval(s.tone);
        this.stats.testing=false;
      }
    },frameMs);
    return true;
  }
}
