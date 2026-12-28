/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {frameMs} from './pcm.ts';
import type {Observation} from './local-speech.ts';

type NearReason='ok'|'none'|'no-near'|'tail-overflow'|'short-quiet'|'too-late'|
  'stale-capture'|'gap'|'unknown-reset'|'conflict';
type NearDiag={reason:NearReason;frames:number;near:number;tail:number;quiet:number;unknown:number;
  minDtMs:number|null;maxDtMs:number|null;maxRms:number;afterNearMs:number|null};
const newDiag=(reason:NearReason):NearDiag=>({reason,frames:0,near:0,tail:0,quiet:0,unknown:0,
  minDtMs:null,maxDtMs:null,maxRms:0,afterNearMs:null});
const bounded=(value:number,limit:number)=>Math.max(0,Math.min(limit,Math.round(value)));

// ASR item IDs and synthesis question IDs are separate namespaces. Bind only
// one ordered, identified ASR start/completion to a fresh synthesis start.
// Packet-to-play is independent: require that reply's own full-frame receipt.
export class AnswerLatency {
  private listening?:{item:string;end?:number;near?:number};
  private last=-Infinity;
  private freshnessMs=35;
  private run=0;
  private near?:number;
  private quiet=0;
  private tail=0;
  private seen=new Set<string>();
  private exhausted=false;
  private generation=0;
  private asrPacket:number|null=null;
  private packetPlayed:number|null=null;
  private packetVoiced:number|null=null;
  private nearVoiced:number|null=null;
  private nearAsr:number|null=null;
  private diagnostic=newDiag('none');

  status() {return {asrPacketMs:this.asrPacket,packetPlayedMs:this.packetPlayed,
    packetVoicedMs:this.packetVoiced,nearVoicedMs:this.nearVoiced,nearAsrMs:this.nearAsr};}
  diag() {return {...this.diagnostic};}

  started(item:string) {
    if (item && this.listening?.item===item && this.listening.end===undefined) return 'duplicate';
    const conflict=!!this.listening && this.listening.end===undefined;
    this.discard();
    this.diagnostic=newDiag('conflict');
    if (this.exhausted || !item || this.seen.has(item)) return false;
    if (this.seen.size>=8192) {this.exhausted=true;this.seen.clear();return false;}
    this.seen.add(item);
    if (!conflict) {this.listening={item};this.diagnostic.reason='no-near';}
    return !conflict;
  }
  completed(item:string,now:number) {
    if (!this.listening || this.listening.item!==item || this.listening.end!==undefined) {
      this.listening=undefined;
      this.diagnostic.reason='conflict';
    } else {
      this.listening.end=now;
      if (this.near===undefined) return; // retain the actual reset reason
      const lag=now-this.near;
      this.diagnostic.afterNearMs=Number.isFinite(lag)?bounded(lag,120000):null;
      // A last observed local frame, not an inferred end of the utterance.
      if (this.quiet<3) this.diagnostic.reason='short-quiet';
      else if (!(lag<=2500)) this.diagnostic.reason='too-late';
      else if (!(now-this.last<=this.freshnessMs)) this.diagnostic.reason='stale-capture';
      else {this.listening.near=this.near;this.diagnostic.reason='ok';}
    }
  }
  duplicateEnd(item:string) {return !!item && this.listening?.item===item && this.listening.end!==undefined;}
  capture(now:number,kind:Observation,seqGap?:boolean,rms?:number) {
    if (!this.listening || this.listening.end!==undefined) return;
    const dt=now-this.last,diag=this.diagnostic;
    if (diag.frames<Number.MAX_SAFE_INTEGER) diag.frames++;
    if (diag[kind]<Number.MAX_SAFE_INTEGER) diag[kind]++;
    if (Number.isFinite(dt)) {
      const ms=bounded(dt,120000);
      diag.minDtMs=Math.min(diag.minDtMs??ms,ms);
      diag.maxDtMs=Math.max(diag.maxDtMs??ms,ms);
    }
    if (rms!==undefined && Number.isFinite(rms)) diag.maxRms=Math.max(diag.maxRms,bounded(rms,32768));
    this.freshnessMs=seqGap===undefined?35:120;
    // A short non-quiet tail holds a qualified timestamp but never advances it.
    // Unknown/residual frames and real gaps break the chain; consecutive media
    // sequences tolerate bursty Windows arrival times but not long stalls.
    const gap=seqGap===true || Number.isFinite(this.last) &&
      (seqGap===undefined ? dt>35 || dt<10 : dt>120);
    if (kind==='unknown' || gap) {
      this.near=undefined;this.run=this.quiet=this.tail=0;
      diag.reason=gap?'gap':'unknown-reset';
    }
    this.last=now;
    if (kind==='near') {
      this.quiet=this.tail=0;this.near=++this.run>=3?now:undefined;
      if (this.near!==undefined) diag.reason='short-quiet';
      else if (diag.reason==='short-quiet') diag.reason='no-near';
    } else if (kind==='tail') {
      this.run=this.quiet=0;
      if (this.near!==undefined && ++this.tail>4) {
        this.near=undefined;diag.reason='tail-overflow';
      }
    } else if (kind==='quiet') {this.run=this.tail=0;this.quiet++;}
  }
  discard() {this.listening=undefined;this.near=undefined;this.last=-Infinity;this.freshnessMs=35;this.run=this.quiet=this.tail=0;}
  reset(keepUtterance=false) {this.generation++;if (!keepUtterance) this.discard();}

  failed() {this.reset();this.asrPacket=this.packetPlayed=this.packetVoiced=this.nearVoiced=this.nearAsr=null;}

  reply() {
    const end=this.listening?.end,near=this.listening?.near;
    this.discard();
    const generation=++this.generation;
    this.asrPacket=this.packetPlayed=this.packetVoiced=this.nearVoiced=null;
    this.nearAsr=end!==undefined && near!==undefined ? Math.round(end-near) : null;
    let packet:number|undefined;
    return {
      paired:end!==undefined,
      packet:(now:number,identified:boolean)=>{
        if (generation!==this.generation || !identified || packet!==undefined) return;
        packet=now;
        if (end!==undefined) this.asrPacket=Math.round(now-end);
      },
      played:(full:boolean,voiced:boolean)=>{
        if (!full || generation!==this.generation || packet===undefined) return;
        const now=performance.now();
        this.packetPlayed??=Math.round(now-packet);
        if (voiced && this.packetVoiced===null) {
          this.packetVoiced=Math.round(now-packet);
          if (near!==undefined) this.nearVoiced=Math.round(now-near);
        }
      },
    };
  }
}

export type Cut = {
  source:'speech'|'manual'|'server';
  queuedMs:number;
  decisionMs:number|null;
  clearMs:number|null;
  resumeMs:number|null;
};

// Only complete bridge playback receipts count. A replacement turn may already
// be synthesized while audio from the previous one is still being played.
export class PlaybackProgress {
  private generation=0;
  private sequence=0;
  private audible=0;
  private played=0;
  private cut?:Cut;
  private decidedAt=0;

  status() {
    return {replyPlayedMs:this.played,...(this.cut ? {lastCut:{...this.cut}} : {})};
  }

  reply() {
    const generation=this.generation;
    const current=++this.sequence;
    return (played:boolean,voiced:boolean)=>{
      if (!played || generation!==this.generation || current<this.audible) return;
      if (current!==this.audible) {
        this.audible=current;
        this.played=0;
      }
      this.played+=frameMs;
      if (voiced && current===this.sequence && this.cut && this.cut.clearMs!==null && this.cut.resumeMs===null) {
        this.cut.resumeMs=Math.round(performance.now()-this.decidedAt);
      }
    };
  }

  reset() {
    this.generation++;
    this.played=0;
  }

  interrupt(source:Cut['source'],queuedMs:number,began?:number) {
    this.reset();
    const generation=this.generation;
    const now=this.decidedAt=performance.now();
    const decisionMs=began===undefined?null:Math.round(now-began);
    const cut:Cut={source,queuedMs,decisionMs,clearMs:null,resumeMs:null};
    this.cut=cut;
    return ()=>{
      if (generation===this.generation && cut.clearMs===null)
        cut.clearMs=Math.round(performance.now()-now);
    };
  }
}
