/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {frameMs} from './pcm.ts';
import type {Receipt} from './played.ts';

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
