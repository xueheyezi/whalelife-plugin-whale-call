/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {frameMs} from './pcm.ts';
import type {Observation} from './local-speech.ts';

// ASR item IDs and synthesis question IDs are separate namespaces. Bind only
// one ordered, identified ASR start/completion to a fresh synthesis start.
// Packet-to-play is independent: require that reply's own full-frame receipt.
export class AnswerLatency {
  private listening?:{item:string;end?:number;near?:number};
  private last=-Infinity;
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

  status() {return {asrPacketMs:this.asrPacket,packetPlayedMs:this.packetPlayed,
    packetVoicedMs:this.packetVoiced,nearVoicedMs:this.nearVoiced,nearAsrMs:this.nearAsr};}

  started(item:string) {
    if (item && this.listening?.item===item && this.listening.end===undefined) return 'duplicate';
    const conflict=!!this.listening && this.listening.end===undefined;
    this.discard();
    if (this.exhausted || !item || this.seen.has(item)) return false;
    if (this.seen.size>=8192) {this.exhausted=true;this.seen.clear();return false;}
    this.seen.add(item);
    if (!conflict) this.listening={item};
    return !conflict;
  }
  completed(item:string,now:number) {
    if (!this.listening || this.listening.item!==item || this.listening.end!==undefined)
      this.listening=undefined;
    else {
      this.listening.end=now;
      // A last observed local frame, not an inferred end of the utterance.
      if (this.quiet>=3 && this.near!==undefined &&
          now-this.near<=2500 && now-this.last<=35) this.listening.near=this.near;
    }
  }
  duplicateEnd(item:string) {return !!item && this.listening?.item===item && this.listening.end!==undefined;}
  capture(now:number,kind:Observation) {
    if (!this.listening || this.listening.end!==undefined) return;
    // A short non-quiet tail holds a qualified timestamp but never advances it.
    // Unknown/residual frames and gaps break the chain unconditionally.
    if (kind==='unknown' || now-this.last>35 || now-this.last<10) {
      this.near=undefined;this.run=this.quiet=this.tail=0;
    }
    this.last=now;
    if (kind==='near') {
      this.quiet=this.tail=0;this.near=++this.run>=3?now:undefined;
    } else if (kind==='tail') {
      this.run=this.quiet=0;
      if (this.near!==undefined && ++this.tail>4) this.near=undefined;
    } else if (kind==='quiet') {this.run=this.tail=0;this.quiet++;}
  }
  discard() {this.listening=undefined;this.near=undefined;this.last=-Infinity;this.run=this.quiet=this.tail=0;}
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
