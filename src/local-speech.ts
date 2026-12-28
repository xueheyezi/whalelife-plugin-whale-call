/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {bytes,frameMs} from './pcm.ts';

const stride=8,n=bytes/stride; // 12 kHz scalar features, 20 ms.
// Compare several lags, not just the frame peak or one frequency measure.
// Scaling a delayed render frame leaves these shape ratios nearly unchanged.
function features(pcm:Buffer) {
  let sum=0,energy=0,d1=0,d3=0,d7=0;
  let previous=pcm.readInt16LE(0);
  for(let i=0;i<bytes;i+=stride) {
    const x=pcm.readInt16LE(i);
    sum+=x;energy+=x*x;d1+=(x-previous)**2;previous=x;
    if (i>=3*stride) d3+=(x-pcm.readInt16LE(i-3*stride))**2;
    if (i>=7*stride) d7+=(x-pcm.readInt16LE(i-7*stride))**2;
  }
  const mean=sum/n,variance=Math.max(0,energy/n-mean*mean);
  return {rms:Math.sqrt(variance),mean,rough:d1/(1+n*variance),
    lag3:d3/(1+(n-3)*variance),lag7:d7/(1+(n-7)*variance)};
}
type Shape=ReturnType<typeof features>;
function near(a:number,b:number,absolute:number,relative:number) {
  return Math.abs(a-b)<=absolute+relative*Math.max(a,b);
}
function resembles(a:Shape,b:Shape) {
  return near(a.rough,b.rough,.002,.15) && near(a.lag3,b.lag3,.012,.15) &&
    near(a.lag7,b.lag7,.028,.15);
}

// Only run on energy candidates that have survived the echo test. A brief
// normalized pitch-lag scan rejects many low-pass/broadband noises that pass
// an energy threshold. No pitch, samples or speech content are retained.
function harmonic(pcm:Buffer,mean:number,min:number) {
  for(let lag=23;lag<=149;lag+=3) {
    let cross=0,a2=0,b2=0;
    for(let i=lag;i<n;i+=2) {
      const a=pcm.readInt16LE(i*stride)-mean,b=pcm.readInt16LE((i-lag)*stride)-mean;
      cross+=a*b;a2+=a*a;b2+=b*b;
    }
    if (cross>0 && cross*cross>min*min*a2*b2) return true;
  }
  return false;
}

const tailMs=150,quietMs=80,maxMs=1500;
export class LocalSpeech {
  private owner=0;
  private floor=40;
  private render:(Shape&{at:number})[]=[];
  private slot=0;
  private unpairedAt=-Infinity;
  private onset?:number;
  private voicedAt=-Infinity;
  private previous=-Infinity;
  private frames=0;
  private strongFrames=0;
  private active=false;
  private inhibited=false;
  private asrSeen=false;
  private quietSince?:number;
  private duckMs:number|null=null;
  private asrMs:number|null=null;

  status() { return {localDuckMs:this.duckMs,localAsrMs:this.asrMs}; }

  // Preserve the last observed numbers for the call summary, not the gate.
  // If the peer is still talking across a turn switch, require a quiet gap.
  release(inhibit=this.frames>0) {
    if (this.active && !this.asrSeen) this.unpairedAt=this.voicedAt;
    this.inhibited ||= inhibit;
    this.frames=this.strongFrames=0;this.onset=undefined;this.active=false;this.asrSeen=false;
  }

  reply(owner:number,paired=false) {
    this.release();
    this.owner=owner;this.render.length=0;this.slot=0;this.unpairedAt=-Infinity;
    if (owner && !paired) this.duckMs=this.asrMs=null;
  }

  sent(owner:number,pcm:Buffer,now:number,target:number) {
    if (!owner || owner!==this.owner) return;
    if (target<1 && this.active && this.onset!==undefined && this.duckMs===null)
      this.duckMs=Math.max(0,Math.round(now-this.onset));
    this.render[this.slot]={...features(pcm),at:now};
    this.slot=(this.slot+1)%8;
  }

  capture(pcm:Buffer,now:number,playing:boolean) {
    if (pcm.length!==bytes) return;
    if (now-this.previous>70) this.release(false);
    this.previous=now;
    const shape=features(pcm),{rms,rough,mean}=shape;
    let ref=false,peak=0,echo=false;
    // Residual echo can lag by several frames, especially just after ducking.
    // Don't use a large fixed fraction of render RMS as an onset threshold:
    // an AEC-clean quiet near-end may be many dB below the far-end.
    for (const r of this.render) if (now-r.at<=160) {
      ref=true;peak=Math.max(peak,r.rms);
      if (rms<r.rms*.8 && resembles(shape,r)) echo=true;
    }
    const enter=Math.max(60,this.floor*2.8,peak*.003);
    const keep=Math.max(28,this.floor*1.6,peak*.0015);
    const strong=rms>=enter;
    // Reject DC/very low-frequency rumble, including isolated mains hum.
    // Ordinary low-pitched voiced speech still has higher harmonics.
    const voiced=!echo && rms>=keep && rough>.0015 && rough<1.35 &&
      harmonic(pcm,mean,strong ? .52 : .62);
    if (!voiced) {
      // Noise estimate follows a falling background quickly, rising only on
      // non-echo/non-voiced frames. Freeze during a qualified active episode;
      // don't learn a quiet syllable or transient as the new floor.
      if (!echo && !this.active && this.onset===undefined) {
        const observed=Math.max(12,Math.min(1200,rms));
        this.floor+=(observed-this.floor)*(observed<this.floor?.19:.045);
      }
      this.quietSince??=now;
      if (now-this.quietSince>=quietMs) this.inhibited=false;
    } else this.quietSince=undefined;

    if (!playing || !this.owner || !ref || this.inhibited) {
      if (!this.active || now-this.voicedAt>=tailMs) this.release(false);
      return;
    }
    if (this.onset!==undefined && now-this.onset>=maxMs) {
      this.release(true);return;
    }
    if (!voiced) {
      // Enter requires repeated evidence, permitting only one short hole.
      // Once active, keep the old reply low through quieter syllables/pauses,
      // but never let silence or broadband noise extend the hangover forever.
      if (now-this.voicedAt>=(this.active?tailMs:60)) this.release(false);
      return;
    }
    if (!this.active && this.onset!==undefined && now-this.onset>100) this.release(false);
    if (this.onset===undefined) this.onset=now-frameMs;
    this.voicedAt=now;
    this.frames++;
    if (strong) this.strongFrames++;
    if (!this.active && this.frames>=3 && this.strongFrames>=2 && now-this.onset>=48) {
      this.active=true;this.duckMs=null;this.asrMs=null;
    }
  }

  target(owner:number,now:number) {
    if (owner!==this.owner || !this.active || this.onset===undefined) return 1;
    const age=now-this.voicedAt;
    if (now-this.onset>=maxMs || age>=tailMs) {this.release(age<tailMs);return 1;}
    if (age>=120) return .55;
    return this.frames>=5 ? .035 : .16;
  }

  started(now:number,identified:boolean) {
    if (!identified || !this.active || this.onset===undefined || now-this.voicedAt>=tailMs ||
        now-this.onset>=maxMs || now-this.unpairedAt<=maxMs) {
      this.duckMs=this.asrMs=null;this.asrSeen=true;return;
    }
    if (!this.asrSeen) this.asrMs=Math.max(0,Math.round(now-this.onset));
    this.asrSeen=true;
  }
}
