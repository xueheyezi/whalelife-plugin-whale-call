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

// Speech attacks can be a noisy consonant followed by a vowel. Admit only
// a changing, band-limited energy envelope as *support* for subsequent
// periodic evidence. It cannot qualify a turn by itself, and is never
// reported as a reliable near-end observation or used to extend a tail.
function attack(pcm:Buffer,shape:Shape,enter:number,keep:number) {
  // Near-periodic low-band attacks and distinctly high-band frication are
  // plausible; ordinary flat broadband noise (roughness around 2) is not.
  if (shape.rms<keep || shape.rough<=.003 || (shape.rough>=1.35 && shape.rough<2.7)) return false;
  const levels:number[]=[];
  for(let start=0;start<bytes;start+=bytes/4) {
    let sum=0,energy=0;
    for(let i=start;i<start+bytes/4;i+=stride) {
      const x=pcm.readInt16LE(i);sum+=x;energy+=x*x;
    }
    const size=n/4;
    levels.push(Math.sqrt(Math.max(0,energy/size-(sum/size)**2)));
  }
  return Math.max(...levels)>=enter &&
    Math.max(...levels)>=1.7*Math.max(keep/2,Math.min(...levels)) &&
    levels.some((v,i)=>i>0 && v>=keep && levels[i-1]>=keep);
}

type Lead={voiced:boolean;strong:boolean;rms:number;rough:number};

const tailMs=150,quietMs=80,maxMs=1500;
export type Observation='near'|'tail'|'quiet'|'unknown';
type NullReason='ok'|'never'|'unpaired'|'uncertain'|'stale'|'unidentified';
const level=(v:number)=>Math.max(0,Math.min(32768,Math.round(v)));
export class LocalSpeech {
  private owner=0;
  private floor=40;
  private render:(Shape&{at:number;owner:number})[]=[];
  private slot=0;
  private unpairedAt=-Infinity;
  private onset?:number;
  private voicedAt=-Infinity;
  private previous=-Infinity;
  private frames=0;
  private strongFrames=0;
  private moderate=0;
  private run=0;
  private lead:Lead[]=[];
  private firm=false;
  private uncertainOnset=false;
  private sealed=false;
  private active=false;
  private inhibited=false;
  private asrSeen=false;
  private quietSince?:number;
  private duckMs:number|null=null;
  private asrMs:number|null=null;
  private counts={frames:0,noRef:0,inhibited:0,echo:0,quiet:0,rough:0,harmonic:0,
    weak:0,strong:0,attack:0,activations:0,duckedFrames:0};
  private maxRms=0;
  private measuredFloor=40;
  private captureLevel=0;
  private nullReason:NullReason='never';

  private count(key:keyof typeof this.counts) {
    if (this.counts[key]<Number.MAX_SAFE_INTEGER) this.counts[key]++;
  }
  diag() {return {...this.counts,maxRms:this.maxRms,floor:this.measuredFloor,nullReason:this.nullReason};}
  // Only the latest bounded energy scalar, even when no reply is playing.
  frameRms() {return this.captureLevel;}

  status() { return {localDuckMs:this.duckMs,localAsrMs:this.asrMs}; }

  // Preserve the last observed numbers for the call summary, not the gate.
  // If the peer is still talking across a turn switch, require a quiet gap.
  release(inhibit=this.frames>0) {
    if (this.active && !this.asrSeen) this.unpairedAt=this.voicedAt;
    this.inhibited ||= inhibit;
    this.frames=this.strongFrames=this.moderate=this.run=0;this.firm=false;
    this.uncertainOnset=false;this.lead.length=0;
    this.onset=undefined;this.active=false;this.asrSeen=false;
  }

  reply(owner:number,paired=false) {
    this.release();
    // An owner switch does not prove a delayed ASR belongs to the new
    // onset. Keep the short ambiguity/echo windows, never the old gain.
    this.owner=owner;
    this.sealed=false;
    if (owner && !paired) this.duckMs=this.asrMs=null;
  }

  sent(owner:number,pcm:Buffer,now:number,target:number) {
    if (!owner || owner!==this.owner) return;
    const ducked=target<1 && pcm.some(byte=>byte!==0);
    if (ducked) this.count('duckedFrames');
    if (ducked && !this.sealed && this.active && !this.uncertainOnset && this.onset!==undefined &&
        this.duckMs===null)
      this.duckMs=Math.max(0,Math.round(now-this.onset));
    this.render[this.slot]={...features(pcm),at:now,owner};
    this.slot=(this.slot+1)%8;
  }

  capture(pcm:Buffer,now:number,playing:boolean,seqGap?:boolean):Observation {
    if (seqGap===true) this.release(false);
    if (pcm.length!==bytes) {this.captureLevel=0;return 'unknown';}
    const gap=now-this.previous;
    // A known consecutive media sequence can arrive in Windows pipe bursts.
    // Only a real sequence gap or a long stall breaks its onset support.
    if ((seqGap===false && gap>120) || (seqGap===undefined && gap>70)) this.release(false);
    if (seqGap===undefined && (gap>35 || gap<10)) this.lead.length=0;
    this.previous=now;
    const shape=features(pcm),{rms,rough,mean}=shape;
    this.captureLevel=level(rms);
    let ref=false,peak=0,echo=false;
    // Residual echo can lag by several frames, especially just after ducking.
    // Don't use a large fixed fraction of render RMS as an onset threshold:
    // an AEC-clean quiet near-end may be many dB below the far-end.
    for (const r of this.render) if (now-r.at<=160) {
      ref ||= r.owner===this.owner;peak=Math.max(peak,r.rms);
      if (rms<r.rms*.8 && resembles(shape,r)) echo=true;
    }
    const enter=Math.max(60,this.floor*2.8,peak*.003);
    const keep=Math.max(28,this.floor*1.6,peak*.0015);
    const strong=rms>=enter;
    // Reject DC/very low-frequency rumble, including isolated mains hum.
    // Ordinary low-pitched voiced speech still has higher harmonics.
    const passesRough=rough>.0015 && rough<1.35;
    const voiced=!echo && rms>=keep && passesRough &&
      harmonic(pcm,mean,strong ? .52 : this.firm ? .50 : .62);
    const canLead=playing && this.owner!==0 && ref && !this.inhibited && !this.active;
    const attackLead=canLead && !echo && !voiced && attack(pcm,shape,enter,keep);
    const evidence=echo?'unknown':voiced && strong?'near':rms<keep?'quiet':'tail';
    const measuring=playing && this.owner!==0;
    if (measuring) {
      this.count('frames');
      if (!ref) this.count('noRef');
      if (this.inhibited) this.count('inhibited');
      this.count(echo?'echo':rms<keep?'quiet':!passesRough?'rough':!voiced?'harmonic':strong?'strong':'weak');
      if (attackLead) this.count('attack');
      this.maxRms=Math.max(this.maxRms,level(rms));
    }
    if (!voiced) {
      // Noise estimate follows a falling background quickly, rising only on
      // non-echo/non-voiced frames. Freeze during a qualified active episode;
      // don't learn a quiet syllable or transient as the new floor.
      if (!echo && !attackLead && !this.active && this.onset===undefined) {
        const observed=Math.max(12,Math.min(1200,rms));
        this.floor+=(observed-this.floor)*(observed<this.floor?.19:.045);
      }
      this.quietSince??=now;
      if (now-this.quietSince>=quietMs) this.inhibited=false;
    } else this.quietSince=undefined;

    if (measuring) this.measuredFloor=level(this.floor);
    if (!playing || !this.owner || !ref || this.inhibited) {
      this.lead.length=0;
      if (!this.active || now-this.voicedAt>=tailMs) this.release(false);
      return evidence;
    }
    if (this.onset!==undefined && now-this.onset>=maxMs) {
      this.release(true);return evidence;
    }
    if (canLead && (voiced || attackLead)) {
      this.lead.push({voiced,strong,rms,rough});
      if (this.lead.length>3) this.lead.shift();
    } else this.lead.length=0;
    if (!voiced) {
      // Enter requires repeated evidence, permitting only one short hole.
      // Once active, keep the old reply low through quieter syllables/pauses,
      // but never let silence or broadband noise extend the hangover forever.
      if (now-this.voicedAt>=(this.active?tailMs:60) &&
          !(attackLead && this.onset===undefined)) this.release(false);
      this.run=0;return evidence;
    }
    if (!this.active && this.onset!==undefined && now-this.onset>100) this.release(false);
    if (this.onset===undefined) this.onset=now-frameMs;
    this.voicedAt=now;
    this.frames++;
    this.run++;
    if (rms>=Math.max(40,this.floor*2.1,peak*.002)) this.moderate++;
    if (strong) this.strongFrames++;
    // Require three contiguous frames in either new path, never treating
    // raw energy or a pair of transients as speech. One attack can bridge
    // two periodic frames. Two quiet periodic frames can be confirmed by
    // a rising strong third frame (rather than waiting for another vowel).
    const linked=this.lead.length===3 && strong && (
      (this.lead.filter(p=>p.voiced).length>=2 && this.lead.some(p=>!p.voiced && p.strong)) ||
      (this.lead.every(p=>p.voiced) &&
       this.lead.slice(0,2).every(p=>!p.strong && rms>=1.45*p.rms)) ||
      // Two adjacent changing, high-band attacks with a similar texture
      // followed by a clear periodic vowel. Neither attack can independently
      // enter the gate; the sharp change in spectrum corroborates the pair.
      (rough<1.0 && this.lead.slice(0,2).every(p=>!p.voiced && p.strong && p.rough>=2.7) &&
       Math.abs(this.lead[0].rough-this.lead[1].rough)<=.6)
    );
    if (!this.active && (linked || (now-this.onset>=48 &&
        ((this.frames>=3 && this.strongFrames>=2) || (this.run>=5 && this.moderate>=5))))) {
      this.active=true;
      this.count('activations');
      // A fricative may be the start of the word or a coincident sound.
      // It enables a faster local gain decision, not a precise onset metric.
      this.uncertainOnset=linked && !this.lead[0].voiced;
      if (!this.sealed) this.duckMs=this.asrMs=null;
    }
    this.firm ||= this.active && ((this.run>=3 && this.strongFrames>=3) || (this.run>=5 && this.moderate>=5));
    return evidence;
  }

  target(owner:number,now:number) {
    if (owner!==this.owner || !this.active || this.onset===undefined) return 1;
    const age=now-this.voicedAt;
    // The playback tick may precede capture on the same wake. Hold a firm
    // episode for that one tick, but only with continuing capture; silence
    // itself releases in capture(), and a stopped microphone has no grace.
    const edge=this.firm && now-this.previous<=frameMs && age<tailMs+frameMs;
    if (now-this.onset>=maxMs || (age>=tailMs && !edge)) {this.release(age<tailMs);return 1;}
    if (this.firm) return this.frames>=4?.018:.060;
    if (age>=120) return .55;
    return this.frames>=5 ? .035 : .16;
  }

  started(now:number,identified:boolean) {
    // A recognition event closes the write window even when the result is
    // deliberately unknown. Null is not permission to backfill on sent().
    this.sealed=true;
    const reason:NullReason=!identified?'unidentified':now-this.unpairedAt<=maxMs?'unpaired':
      this.uncertainOnset?'uncertain':!this.active || this.onset===undefined?'never':
      now-this.voicedAt>=tailMs || now-this.onset>=maxMs?'stale':'ok';
    this.nullReason=reason;
    if (reason!=='ok' || this.onset===undefined) {
      this.duckMs=this.asrMs=null;this.asrSeen=true;return;
    }
    if (!this.asrSeen) this.asrMs=Math.max(0,Math.round(now-this.onset));
    this.asrSeen=true;
  }

  // A confirmed short assent/failed recognition is over. Future qualified
  // speech on this same reply is a new episode, after the quiet-gap gate.
  finished() {this.release(true);this.sealed=false;this.unpairedAt=-Infinity;}
}
