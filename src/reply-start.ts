/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {bytes,frameMs} from './pcm.ts';
import {Speaker} from './resample.ts';

const stride=bytes/2, maxSkip=200/frameMs;
export const nonzero=(pcm:Buffer)=>pcm.some(byte=>byte!==0);

// One instance per reply. Inspect exact source bytes BEFORE FIR rounding:
// even a single low bit closes the gate. Only complete leading frames
// qualify. Once the budget is spent, preserve silence including mid-phrase.
export class ReplyStart {
  private speaker=new Speaker();
  private partial=Buffer.allocUnsafe(stride);
  private used=0;
  private skipped=0;
  private open=true;

  push(chunk:Buffer,end:boolean,emit:(frames:Buffer[])=>void) {
    while(this.open && chunk.length) {
      const n=Math.min(stride-this.used,chunk.length);
      chunk.copy(this.partial,this.used,0,n);
      chunk=chunk.subarray(n);
      this.used+=n;
      if (this.used!==stride) break;
      this.used=0;
      if (!nonzero(this.partial)) {
        if (this.skipped<maxSkip) this.skipped++;
        else emit([Buffer.alloc(bytes)]);
        // Even beyond the skip budget, no zero frame consumes the fast
        // voiced onset. The FIR history of all preceding zeros is still zero.
        continue;
      }
      this.open=false;
      // Deliver before interpolating any later frames from this same packet.
      // Do not take extra lookahead only when it happens to share this packet:
      // the exact same PCM must render identically if fragmented at 20 ms.
      emit([this.speaker.first(this.partial)]);
    }
    if (this.open && !end) return;
    const rest=this.open?this.partial.subarray(0,this.used):chunk;
    if (end) {this.used=0;this.open=false;}
    if (rest.length || end) emit(this.speaker.push(rest,end));
  }
}
