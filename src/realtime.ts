/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import WebSocket from 'ws';
import { record } from './bridge.ts';
import { frameMs } from './pcm.ts';
import { Microphone } from './resample.ts';
import { ReplyStart, nonzero } from './reply-start.ts';
import { PlayedTurns, type Receipt } from './played.ts';
import { LocalSpeech } from './local-speech.ts';
import { AnswerLatency, PlaybackProgress, type Cut } from './playback.ts';
import { Overlap, defaults, type Delivery } from './delivery.ts';
import type { Prepared } from './persona.ts';
import { createSession, decodeAudio, disconnect, eventFailed, handshakeIssue, serviceIssue, type SeedOptions } from './seed.ts';

type Packet = Record<string,unknown>;
type Output = { write:(pcm:Buffer,ack?:Receipt)=>boolean; clear:(cleared?:()=>void)=>boolean; pending:()=>number };
type Phase='idle'|'invalid'|'connecting'|'listening'|'responding'|'interrupting'|'stopped'|'failed';
export type VoiceState={
  phase:Phase; active:boolean; uploaded:number; dropped:number; bufferedMs:number;
  interruptions:number; firstPacketMs:number|null; connectMs:number|null;
  peakBufferedMs:number; pressure?:'upload'|'queue'|'playback'|'history';
  replyPlayedMs:number; lastCut?:Cut;
  localDuckMs:number|null; localAsrMs:number|null; asrPacketMs:number|null; packetPlayedMs:number|null;
  packetVoicedMs:number|null; nearVoicedMs:number|null; nearAsrMs:number|null;
  localDiag?:ReturnType<LocalSpeech['diag']>;
  nearDiag?:ReturnType<AnswerLatency['diag']>;
  issue?:'timeout'|'protocol'|'backlog'|ReturnType<typeof handshakeIssue>|ReturnType<typeof serviceIssue>;
  delivery?:Delivery; evaluating?:boolean; acknowledgments?:number;
};
export const voiceState=(phase:Phase):VoiceState=>({
  localDuckMs:null,localAsrMs:null,asrPacketMs:null,packetPlayedMs:null,packetVoicedMs:null,nearVoicedMs:null,nearAsrMs:null,
  phase, active:false, uploaded:0, dropped:0, bufferedMs:0, peakBufferedMs:0, replyPlayedMs:0, interruptions:0, firstPacketMs:null, connectMs:null,
});

// Windows timers may wake on a ~16 ms tick. Keep an absolute audio clock:
// scheduling every frame relative to the last wake would drift to ~32 ms/frame.
class Pacer {
  private due=0;
  private earliest=0;
  private timer?:NodeJS.Timeout;

  pump(send:()=>boolean, arrivalSlack=1) {
    const now=performance.now();
    if (now>=this.due-arrivalSlack && now>=this.earliest) {
      // A packet arrival may precede the timer. Send at most one frame per wake,
      // cap catch-up to half a frame, and re-anchor after a long stall.
      clearTimeout(this.timer);
      this.timer=undefined;
      this.earliest=now+frameMs/2;
      this.due=!this.due || now-this.due>3*frameMs ? now+frameMs : this.due+frameMs;
      if (!send()) return;
    }
    if (this.timer) return;
    this.timer=setTimeout(()=>{
      this.timer=undefined;
      this.pump(send);
    },Math.max(1,Math.floor(Math.max(this.due,this.earliest)-performance.now())));
  }

  reset() { clearTimeout(this.timer); this.timer=undefined; this.due=this.earliest=0; }
}

function id(value:unknown) {
  if (value===undefined || value===null) return '';
  if (typeof value!=='string' || value.length>256) throw Error();
  return value;
}

type Reply = { question:string; response:string };
type FrameAck=(full:boolean,voiced:boolean)=>void;
type Turn = Reply & { speaker:ReplyStart; received:boolean; signal:boolean; failed?:boolean; receipt:FrameAck; owner:number; timing:ReturnType<AnswerLatency['reply']>; ambiguous?:boolean };
function conflicts(a:Reply,b:Reply) {
  return !!((a.question && b.question && a.question!==b.question) ||
    (a.response && b.response && a.response!==b.response));
}
// Generated speech can arrive much faster than realtime. This is a ceiling
// (~2.88 MB of PCM), never a target. The bridge still accepts only 100 ms.
const maxFrames=30000/frameMs;
const blockedLimitMs=1500;

// One instance owns exactly one cloud session. No retry, history or audio crosses this boundary.
export class Realtime {
  private config:SeedOptions;
  private out:Output;
  private ws?:WebSocket;
  private state=voiceState('idle');
  private startedAt=0;
  private shutdown=Promise.resolve(false);
  private serial=0;
  private deadline?:NodeJS.Timeout;
  private mic=new Microphone();
  private input:{data:Buffer; at:number; uploaded?:(at:number)=>void}[]=[];
  private output:{pcm:Buffer;ack:FrameAck;owner:number}[]=[];
  private instructions?:string;
  private played?:PlayedTurns;
  private progress=new PlaybackProgress();
  private overlap?:Overlap;
  private local?:LocalSpeech;
  private latency=new AnswerLatency();
  private owner=0;
  private flushEpoch=0;
  private waitingClear=false;
  private renderUntil=-Infinity;
  private sendClock=new Pacer();
  private playClock=new Pacer();
  private blockedAt?:number;
  private turn?:Turn;
  private draining?:Reply;
  private canceling?:Reply;
  private retired=new Set<string>();
  private endOfSpeech?:number;

  constructor(config:SeedOptions, output:Output, prepared?:Prepared) {
    this.config=config;
    this.out=output;
    this.instructions=prepared?.instructions;
    if (prepared?.remember) this.played=new PlayedTurns(prepared.remember);
    if (config.delivery?.interruption==='balanced') {
      this.local=new LocalSpeech();
      this.overlap=new Overlap((item,began)=>{
        if (!this.state.active) return;
        this.interrupt(false,began);
        this.played?.start(item);
      });
    }
  }

  status():VoiceState {
    const state:VoiceState={...this.state,...this.progress.status(),...this.local?.status(),...this.latency.status(),bufferedMs:this.output.length*frameMs,
      delivery:{...(this.config.delivery??defaults)},...this.overlap?.stats()};
    // Opt-in local reader only: ordinary host JSON and object spreads omit it.
    if (this.local) Object.defineProperty(state,'localDiag',{value:this.local.diag()});
    Object.defineProperty(state,'nearDiag',{value:this.latency.diag()});
    return state;
  }

  start() {
    if (this.state.phase!=='idle') return;
    this.startedAt=performance.now();
    this.state.phase='connecting';
    this.state.active=true;
    try {
      const ws=this.ws=this.config.open();
      this.arm(8500);
      ws.on('error',()=>this.stop('network'));
      ws.once('unexpected-response',(_request,response)=>{
        this.stop(handshakeIssue(response.statusCode));
        response.destroy();
      });
      ws.on('close',()=>this.stop('network'));
      ws.on('open',()=>{
        this.send(createSession(this.config.voice,this.instructions,this.config.delivery,this.config.ttsModel,
          {strictAudit:this.config.strictAudit,enableMusic:this.config.enableMusic,webSearch:this.config.webSearch}));
        this.instructions=undefined;
      });
      ws.on('message',(data,binary)=>{
        if (!this.state.active) return;
        try {
          if (binary) throw Error();
          this.receive(record(JSON.parse(data.toString())));
        } catch { this.stop('protocol'); }
      });
    } catch { this.stop('network'); }
  }

  private arm(ms:number) {
    clearTimeout(this.deadline);
    this.deadline=setTimeout(()=>this.stop('timeout'),ms);
  }

  private send(packet:Packet) {
    if (!this.state.active) return false;
    const ws=this.ws;
    if (!ws || ws.readyState!==WebSocket.OPEN) { this.stop('network'); return false; }
    if (ws.bufferedAmount>8192) { this.backlog('upload'); return false; }
    try {
      ws.send(JSON.stringify({...packet,event_id:'event_'+(++this.serial)}));
      return true;
    } catch { this.stop('network'); return false; }
  }

  private upload(frame:(typeof this.input)[number]) {
    const audio=this.mic.convert(frame.data).toString('base64');
    const at=performance.now();
    if (!this.send({type:'input_audio_buffer.append',audio})) return false;
    this.state.uploaded++;
    frame.uploaded?.(at);
    return true;
  }

  // Explicit sample-check mode only. Normal calls retain server-side VAD.
  commitInput():boolean {
    if (!this.state.active || this.state.phase==='connecting') return false;
    while (this.input.length) {
      const frame=this.input.shift()!;
      if (performance.now()-frame.at>75) {this.state.dropped++;continue;}
      if (!this.upload(frame)) return false;
    }
    this.sendClock.reset();
    return this.send({type:'input_audio_buffer.commit'});
  }

  capture(data:Buffer,seqGap?:boolean,uploaded?:(at:number)=>void) {
    if (!this.state.active || this.state.phase==='connecting') return;
    const at=performance.now();
    this.input.push({data,at,uploaded});
    this.sendClock.pump(()=>{
      while (this.input.length && performance.now()-this.input[0].at>75) {
        this.input.shift();
        this.state.dropped++;
      }
      const frame=this.input.shift();
      if (!frame || !this.state.active) return false;
      if (!this.upload(frame)) return false;
      return !!this.input.length;
    },5); // Accept a live capture slightly early instead of waiting one Windows tick.
    // The same wake can bring both a new frame and an overdue send. Drop
    // only if three frames are still queued ahead of the new one after pumping.
    if (this.input.length>3) { this.input.shift(); this.state.dropped++; }
    // Observe after upload scheduling; the detector has no write access to either queue.
    if (this.state.active && this.local) {
      const playing=!!(this.turn?.received || this.output.length || this.out.pending());
      const observation=this.local.capture(data,at,playing,seqGap);
      if (playing || this.waitingClear) this.renderUntil=Math.max(this.renderUntil,at+160);
      this.latency.capture(at,at<=this.renderUntil?'unknown':observation,seqGap,this.local.frameRms());
    }
  }

  private backlog(source:NonNullable<VoiceState['pressure']>) {
    this.state.pressure=source;
    this.stop('backlog');
  }

  private play(frames:Buffer[],turn:Turn) {
    const {receipt,owner}=turn;
    if (this.output.length+frames.length>maxFrames) { this.backlog('queue'); return; }
    for (const pcm of frames) {
      const sourceSignal=nonzero(pcm),remember=this.played?.frame();
      turn.signal ||= sourceSignal;
      this.output.push({pcm,owner,ack:(played,voiced)=>{
        if (turn.failed) return;
        receipt(played,voiced);
        remember?.(played && (!sourceSignal || voiced));
      }});
    }
    this.state.peakBufferedMs=Math.max(this.state.peakBufferedMs,this.output.length*frameMs);
    this.pumpOutput();
  }

  private pumpOutput() {
    if (!this.output.length) return;
    this.playClock.pump(()=>{
      if (!this.output.length || !this.state.active) return false;
      const {pcm,ack,owner}=this.output[0];
      const write=(data:Buffer)=>{
        // Count the signal actually submitted, after gain. A refused write
        // owns no receipt, even if a mock or stale bridge calls back later.
        const voiced=nonzero(data);
        let accepted:boolean|undefined,early:boolean|undefined,done=false;
        const confirm=(full:boolean)=>{
          if (accepted===undefined) {early??=full;return;}
          if (!accepted || done) return;
          done=true;ack(full,voiced);
        };
        accepted=this.out.write(data,confirm);
        if (accepted && voiced)
          this.renderUntil=Math.max(this.renderUntil,performance.now()+this.out.pending()+160);
        if (early!==undefined) confirm(early);
        return accepted;
      };
      let sent:boolean;
      if (this.overlap && this.local) {
        const local=this.local, gain=local.target(owner,performance.now());
        sent=this.overlap.write(pcm,(data,localChanged)=>{
          if (!write(data)) return false;
          local.sent(owner,data,performance.now(),localChanged ? gain : 1);
          return true;
        },gain);
      } else sent=write(pcm);
      if (sent) {
        this.blockedAt=undefined;
        this.output.shift();
      } else if (this.state.active && this.output.length) {
        const now=performance.now();
        this.blockedAt??=now;
        if (now-this.blockedAt>=blockedLimitMs) this.backlog('playback');
      }
      return !!this.output.length;
    });
  }

  private remember({response,question}:Reply, event='') {
    if (response) this.retired.add('r:'+response);
    if (question) this.retired.add('q:'+question);
    if (event) this.retired.add('e:'+event);
    // Never forget an interrupted ID during a session.
    if (this.retired.size>8192) this.backlog('history');
  }

  private retire() {
    if (this.turn) this.remember(this.turn);
    this.turn=undefined;
  }

  private flush(cleared?:()=>void,keepUtterance=false) {
    const epoch=++this.flushEpoch;
    this.local?.reply(0);
    this.latency.reset(keepUtterance);
    if (!cleared) this.progress.reset();
    this.draining=undefined;
    this.overlap?.clear(true);
    this.played?.discard();
    this.playClock.reset();
    this.blockedAt=undefined;
    this.output.length=0;
    let confirmed=false;
    this.waitingClear=true;
    this.out.clear(()=>{
      if (confirmed || epoch!==this.flushEpoch) return;
      confirmed=true;
      this.waitingClear=false;
      this.renderUntil=Math.max(this.renderUntil,performance.now()+160);
      cleared?.();
      // Only a first write blocked by THIS clear may bypass its retry tick.
      // Once a write succeeds, resume the ordinary absolute frame clock.
      if (this.state.active && this.blockedAt!==undefined && this.output.length) {
        this.playClock.reset();
        this.pumpOutput();
      }
    });
  }

  interrupt(remote=false,began?:number) {
    if (!this.state.active || this.state.phase==='connecting') return false;
    this.overlap?.clear(true);
    if (this.state.phase==='interrupting') {
      if (remote) {
        clearTimeout(this.deadline);
        this.canceling=undefined;
        this.state.phase='listening';
      }
      return false;
    }
    const generating=!!this.turn;
    if (!generating && !this.output.length && !this.out.pending()) return false;
    this.state.interruptions++;
    if (this.turn && !remote) this.canceling={question:this.turn.question,response:this.turn.response};
    this.retire();
    if (!this.state.active) return true;
    const cleared=this.progress.interrupt(remote?'server':began===undefined?'manual':'speech',
      this.output.length*frameMs+this.out.pending(),began);
    this.flush(cleared,began!==undefined);
    if (!this.state.active) return true;
    if (generating && !remote) {
      this.state.phase='interrupting';
      this.arm(2500);
      this.send({type:'response.cancel'});
    } else this.state.phase='listening';
    return true;
  }

  private receive(msg:Packet) {
    if (typeof msg.type!=='string') throw Error();
    if (msg.type==='error' || msg.type==='session.closed') { this.stop(serviceIssue(msg)); return; }
    if (msg.type==='input_audio_buffer.committed') {
      if (eventFailed(msg)) this.stop(serviceIssue(msg));
      return;
    }
    if (this.state.phase==='connecting') {
      if (msg.type!=='session.created') throw Error();
      if (eventFailed(msg)) { this.stop(serviceIssue(msg)); return; }
      this.state.connectMs=Math.round(performance.now()-this.startedAt);
      clearTimeout(this.deadline);
      this.state.phase='listening';
      return;
    }
    if (msg.type==='conversation.item.input_audio_transcription.started') {
      const item=id(msg.item_id);
      const identified=this.latency.started(item);
      if (identified==='duplicate') return;
      this.endOfSpeech=undefined;
      this.local?.started(performance.now(),identified);
      if (this.overlap && (this.turn || this.output.length || this.out.pending())) {
        this.overlap.begin(id(msg.item_id));
        return;
      }
      this.interrupt(false,performance.now());
      this.played?.start(id(msg.item_id));
      return;
    }
    if (msg.type==='conversation.item.input_audio_transcription.delta') {
      this.overlap?.delta(id(msg.item_id),msg.delta);
      return;
    }
    if (msg.type==='conversation.item.input_audio_transcription.completed') {
      const item=id(msg.item_id);
      if (this.latency.duplicateEnd(item)) return;
      if (this.overlap?.completed(item,msg.transcript ?? msg.text)) {
        if (!this.overlap.stats().evaluating) this.local?.finished();
        this.latency.discard();return;
      }
      this.endOfSpeech=performance.now();
      this.latency.completed(item,this.endOfSpeech);
      this.played?.transcribed(id(msg.item_id),msg.transcript ?? msg.text);
      return;
    }
    if (msg.type==='conversation.item.input_audio_transcription.failed') {
      this.latency.discard();
      if (this.overlap?.failed(id(msg.item_id))) {
        if (!this.overlap.stats().evaluating) this.local?.finished();
        return;
      }
      this.played?.discard();
      return;
    }
    if (msg.type==='response.output_text.done' && this.played) {
      const question=id(msg.question_id),response=id(msg.response_id);
      if (this.played.waitingText(question,response) || (this.state.phase!=='interrupting' &&
          !this.retired.has('r:'+response) && !this.retired.has('q:'+question))) {
        this.played.text(question,response,msg.text);
      }
      return;
    }
    if (msg.type==='response.canceled') {
      const event=id(msg.event_id);
      const reply={question:id(msg.question_id),response:id(msg.response_id)};
      const tail=!this.turn && (this.output.length || this.out.pending()) ? this.draining : undefined;
      const expected=this.canceling ?? this.turn ?? tail;
      if (this.retired.has('e:'+event) || (expected && conflicts(expected,reply))) return;
      if (!this.canceling && !tail && (this.retired.has('r:'+reply.response) || this.retired.has('q:'+reply.question))) return;
      this.remember(reply,event);
      this.interrupt(true);
      return;
    }
    // response.done carries usage and can arrive after the next utterance.
    if (!['response.output_audio.started','response.output_audio.delta','response.output_audio.done'].includes(msg.type)) return;
    const question=id(msg.question_id), response=id(msg.response_id);
    const reply={question,response};
    // The start may only carry a question ID. Learn the corresponding response
    // from a late chunk even while muted, so an ID-only replay cannot leak.
    if (this.retired.has('r:'+response) || this.retired.has('q:'+question)) {
      // A repeated old start can be followed by ID-less chunks. Do not
      // attribute those to the current answer without positive identification.
      if (this.turn && msg.type==='response.output_audio.started') this.turn.ambiguous=true;
      this.remember(reply);
      if (this.canceling && !conflicts(this.canceling,reply)) {
        this.canceling.question||=question;
        this.canceling.response||=response;
      }
      return;
    }
    if (this.state.phase==='interrupting') return;
    if (msg.type==='response.output_audio.started') {
      const evaluating=this.overlap?.stats().evaluating;
      if (evaluating && (!this.turn || conflicts(this.turn,reply))) {
        // The provider already moved on. Sending cancel now could stop its new reply.
        if (!this.interrupt(true)) this.flush();
        if (!this.state.active) return;
      } else if (this.turn && conflicts(this.turn,reply)) {
        this.retire();
        if (!this.state.active) return;
        this.flush();
        if (!this.state.active) return;
      }
      if (!this.turn) {
        const owner=++this.owner,timing=this.latency.reply(),progress=this.progress.reply();
        this.local?.reply(owner,timing.paired);
        this.overlap?.clear(true);
        this.turn={question,response,speaker:new ReplyStart(),received:false,signal:false,owner,timing,
          receipt:(played,voiced)=>{progress(played,voiced);timing.played(played,voiced)}};
      }
      this.state.phase='responding';
    }
    // Require a fresh synthesis start and bind its first non-empty IDs.
    const turn=this.turn;
    if (!turn || conflicts(turn,reply)) return;
    if (turn.ambiguous) {
      if (!(response && response===turn.response) && !(question && question===turn.question)) return;
      turn.ambiguous=false;
    }
    turn.response||=response;
    turn.question||=question;
    if (msg.type==='response.output_audio.delta') {
      // Seeduplex can send IDs only on started. On this ordered socket the
      // active turn owns subsequent anonymous PCM until done or cancellation.
      if (!turn.response && !turn.question) throw Error();
      const arrived=performance.now(),audio=decodeAudio(msg.delta);
      if (!turn.received) {
        turn.received=true;
        turn.timing.packet(arrived,!!(turn.question || turn.response));
        this.state.firstPacketMs=this.endOfSpeech===undefined ? null : Math.round(performance.now()-this.endOfSpeech);
        this.endOfSpeech=undefined;
      }
      turn.speaker.push(audio,false,frames=>{if(this.state.active)this.play(frames,turn);});
    } else if (msg.type==='response.output_audio.done') {
      if (eventFailed(msg)) {
        turn.failed=true;this.played?.discard();this.latency.failed();this.local?.reply(0);
      }
      this.draining={question:turn.question,response:turn.response};
      this.retire();
      if (!this.state.active) return;
      this.state.phase='listening';
      turn.speaker.push(Buffer.alloc(0),true,frames=>{if(this.state.active)this.play(frames,turn);});
      if (turn.signal && !turn.failed) this.played?.ended(turn.question,turn.response);
      else this.played?.discard();
    }
  }

  stop(issue?:VoiceState['issue']) {
    if (!this.state.active) return false;
    this.state.active=false;
    this.state.phase=issue?'failed':'stopped';
    this.state.issue=issue;
    clearTimeout(this.deadline);
    this.sendClock.reset();
    this.input.length=0;
    this.instructions=undefined;
    this.mic=new Microphone();
    this.turn=undefined;
    this.canceling=undefined;
    this.retired.clear();
    this.flush();
    if (this.ws) this.shutdown=disconnect(this.ws);
    this.ws=undefined;
    return true;
  }

  whenClosed(){return this.shutdown}
}
