/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { bytes, format } from './pcm.ts';

// Blackman-windowed sinc. Both filters run on the 48 kHz timeline with 1 ms group delay.
const delay = 48;
function kernel(hz: number) {
  const cutoff = 2 * hz / format.sampleRate;
  const taps = Float64Array.from({length:2*delay+1}, (_, i) => {
    const x = i-delay;
    const window = 0.42 + 0.5*Math.cos(Math.PI*x/delay) + 0.08*Math.cos(2*Math.PI*x/delay);
    return window * (x ? Math.sin(Math.PI*x*cutoff)/(Math.PI*x) : cutoff);
  });
  const sum = taps.reduce((a,b) => a+b);
  return taps.map(v => v/sum);
}
const down = kernel(6900);
const up = kernel(10500).map(v => 2*v);
function clip(v: number) { return Math.min(32767,Math.max(-32768,Math.round(v))); }

// Keep a separate history per direction and per call. Never decimate without low-pass filtering.
export class Microphone {
  private samples = new Int16Array(2*delay+bytes/2);

  convert(frame: Buffer) {
    if (frame.length!==bytes) throw Error('收音帧长无效');
    const a=this.samples;
    for (let i=0;i<bytes/2;i++) a[2*delay+i]=frame.readInt16LE(i*2);
    const pcm=Buffer.allocUnsafe(bytes/3);
    for (let i=0;i<bytes/2;i+=3) {
      let sum=0;
      for (let k=0;k<down.length;k++) sum+=a[i+k]*down[k];
      pcm.writeInt16LE(clip(sum),i/3*2);
    }
    a.copyWithin(0,bytes/2);
    return pcm;
  }
}

// Reassemble arbitrary network fragments before interpolation. Hold one millisecond
// of lookahead so the last audible sample survives even at an exact frame boundary.
export class Speaker {
  private history = new Int16Array(delay);
  private rest = Buffer.alloc(0);

  // Reply startup only. The usual centered FIR needs 24 future input samples;
  // waiting for a whole network packet for that 1 ms is unnecessary. Extend
  // just this edge with even reflection. Unlike extrapolating from the last
  // sample, reflection cannot introduce larger synthetic peaks at a high-
  // frequency turning point (or clip the synthetic wing itself).
  // The synthetic wing is used only by the FIR, never played or carried into
  // the next frame. Use the same edge for every packetization of a reply.
  first(frame:Buffer) {
    if (frame.length!==bytes/2) throw Error('语音首帧长度无效');
    const wing=Buffer.allocUnsafe(delay);
    for(let i=0;i<delay/2;i++)
      wing.writeInt16LE(frame.readInt16LE(frame.length-4-2*i),2*i);
    const [pcm]=this.push(Buffer.concat([frame,wing]));
    this.rest=Buffer.alloc(0);
    return pcm;
  }

  push(chunk: Buffer, end=false): Buffer[] {
    const stride=bytes/2;
    const data=Buffer.concat([this.rest,chunk]);
    if (end && data.length%2) throw Error('语音样本不完整');
    const count=end ? Math.ceil(data.length/stride) : Math.max(0,Math.floor((data.length-delay)/stride));
    const result: Buffer[]=[];
    if (count) {
      const a=new Int16Array(delay + count*stride/2 + delay/2);
      a.set(this.history);
      const length=Math.min(Math.floor(data.length/2),a.length-delay);
      for (let i=0;i<length;i++) a[delay+i]=data.readInt16LE(2*i);
      for (let n=0;n<count;n++) {
        const pcm=Buffer.allocUnsafe(bytes);
        for (let i=0;i<bytes/2;i++) {
          let sum=0;
          const start=delay/2+(n*bytes/2+i+1>>1);
          for (let k=i%2;k<up.length;k+=2) sum+=a[start+(k>>1)]*up[k];
          pcm.writeInt16LE(clip(sum),i*2);
        }
        result.push(pcm);
      }
      this.history.set(a.subarray(count*stride/2,count*stride/2+delay));
    }
    this.rest=end ? Buffer.alloc(0) : Buffer.from(data.subarray(count*stride));
    return result;
  }
}
