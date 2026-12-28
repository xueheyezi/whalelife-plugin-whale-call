/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {frameMs} from './pcm.ts';
import type {Receipt} from './played.ts';

// ASR item IDs and synthesis question IDs are separate namespaces. Bind only
// one ordered, identified ASR start/completion to a fresh synthesis start.
// Packet-to-play is independent: require that reply's own full-frame receipt.
export class AnswerLatency {
  private listening?:{item:string;end?:number};
  private seen=new Set<string>();
  private exhausted=false;
  private generation=0;
  private asrPacket:number|null=null;
  private packetPlayed:number|null=null;

  status() {return {asrPacketMs:this.asrPacket,packetPlayedMs:this.packetPlayed};}

  started(item:string) {
    const conflict=!!this.listening && this.listening.end===undefined;
    this.listening=undefined;
    if (this.exhausted || !item || this.seen.has(item)) return false;
    if (this.seen.size>=8192) {this.exhausted=true;this.seen.clear();return false;}
    this.seen.add(item);
    if (!conflict) this.listening={item};
    return !conflict;
  }
  completed(item:string,now:number) {
    if (!this.listening || this.listening.item!==item || this.listening.end!==undefined)
      this.listening=undefined;
    else this.listening.end=now;
  }
  discard() {this.listening=undefined;}
  reset(keepUtterance=false) {this.generation++;if (!keepUtterance) this.discard();}

  failed() {this.reset();this.asrPacket=this.packetPlayed=null;}

  reply() {
    const end=this.listening?.end;
    this.discard();
    const generation=++this.generation;
    this.asrPacket=this.packetPlayed=null;
    let packet:number|undefined;
    return {
      paired:end!==undefined,
      packet:(now:number,identified:boolean)=>{
        if (generation!==this.generation || !identified || packet!==undefined) return;
        packet=now;
        if (end!==undefined) this.asrPacket=Math.round(now-end);
      },
      played:(full:boolean)=>{
        if (full && generation===this.generation && packet!==undefined && this.packetPlayed===null)
          this.packetPlayed=Math.round(performance.now()-packet);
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

  reply():Receipt {
    const generation=this.generation;
    const current=++this.sequence;
    return played=>{
      if (!played || generation!==this.generation || current<this.audible) return;
      if (current!==this.audible) {
        this.audible=current;
        this.played=0;
      }
      this.played+=frameMs;
      if (this.cut && this.cut.clearMs!==null && this.cut.resumeMs===null) {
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
