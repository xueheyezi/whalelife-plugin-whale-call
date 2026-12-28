/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {record} from './bridge.ts';

export type Delivery={
  tone:'configured'|'vivi'|'xiaohe'|'yunzhou'|'xiaotian';
  speed:number;
  loudness:number;
  normalize:boolean;
  interruption:'instant'|'balanced';
};

export const defaults:Delivery={tone:'configured',speed:0,loudness:0,normalize:false,interruption:'instant'};

// No arbitrary voice IDs, endpoint, prompt or vendor extensions may come from a browser.
export function delivery(raw:unknown):Delivery {
  const data=record(raw);
  const {tone,speed,loudness,normalize,interruption}=data;
  if (Object.keys(data).length!==5 ||
      (tone!=='configured' && tone!=='vivi' && tone!=='xiaohe' && tone!=='yunzhou' && tone!=='xiaotian') ||
      typeof speed!=='number' || !Number.isInteger(speed) || speed< -25 || speed>25 ||
      typeof loudness!=='number' || !Number.isInteger(loudness) || loudness< -25 || loudness>25 ||
      typeof normalize!=='boolean' || (interruption!=='instant' && interruption!=='balanced')) throw Error('通话声音参数无效');
  return {tone,speed,loudness,normalize,interruption};
}

export function speakerId(base:string,tone:Delivery['tone']) {
  if (tone==='vivi') return 'zh_female_vv_jupiter_bigtts';
  if (tone==='xiaohe') return 'zh_female_xiaohe_jupiter_bigtts';
  if (tone==='yunzhou') return 'zh_male_yunzhou_jupiter_bigtts';
  if (tone==='xiaotian') return 'zh_male_xiaotian_jupiter_bigtts';
  return base;
}

export const cadence=[
  '这是实时电话。只说听得见的话，用声音和停顿表达情绪，不要朗读括号动作、表情、标题或舞台提示。',
  '随对方的节奏接话。遇到犹豫或没说完的半句话，先留出一点空白。听到短促附和，可以顺着原话说完，不必从头重复。',
  '一次只接一个重点，允许只应一声。对方情绪低落时放慢一点，先回应感受。开心时语调自然上扬。无需每次都追问。',
  '对方明确说停或要换话题时，立即让出话轮。不要声称自己发送了消息、操作了设备或定好了提醒。',
].join('');

// A small, deliberately conservative set. A prefix is only provisional.
// “嗯，等一下” and “对了” must still cut in even after the first syllable.
const acknowledgments=new Set(['嗯','嗯嗯','嗯哼','噢','哦','喔','对对','对对对','是啊','是呀','我在听','你继续','继续说']);
const strip=(s:string)=>s.replace(/[\s，。！、…,.!~～]+/gu,'');
const initialWait=160;
const maxWait=600;
type Candidate={item:string;began:number;prefix:string;timer:NodeJS.Timeout};

export class Overlap {
  private pending?:Candidate;
  private take:(item:string,began:number)=>void;
  private gain=1;
  private count=0;

  constructor(take:(item:string,began:number)=>void) { this.take=take; }

  stats() { return {evaluating:!!this.pending,acknowledgments:this.count}; }

  begin(item:string) {
    if (this.pending) {
      if (!item || this.pending.item===item) return;
      if (!this.pending.item) { this.pending.item=item; return; }
      this.clear();
    }
    const timer=setTimeout(()=>this.confirm(),initialWait);
    this.pending={item,began:performance.now(),prefix:'',timer};
  }

  private matches(item:string) {
    const p=this.pending;
    if (!p || (p.item && item && p.item!==item)) return false;
    p.item||=item;
    return true;
  }

  delta(item:string,value:unknown) {
    if (!this.matches(item) || typeof value!=='string' || !value) return;
    const p=this.pending!;
    if (value.length>32) return this.confirm();
    const next=p.prefix+strip(value);
    if (!next) return;
    if (![...acknowledgments].some(word=>word.startsWith(next))) return this.confirm();
    // A single short filler may have a slow final transcript. Never extend
    // the deadline indefinitely, even with repeated partial hypotheses.
    if (!acknowledgments.has(p.prefix) && acknowledgments.has(next)) {
      clearTimeout(p.timer);
      p.timer=setTimeout(()=>this.confirm(),Math.max(1,maxWait-(performance.now()-p.began)));
    }
    p.prefix=next;
  }

  // true means this event should not replace the original conversation turn.
  completed(item:string,value:unknown) {
    if (!this.pending) return false;
    if (!this.matches(item)) return true;
    if (typeof value==='string' && value.length<=32 && acknowledgments.has(strip(value))) {
      this.count++;
      this.clear();
      return true;
    }
    this.confirm();
    return false;
  }

  failed(item:string) {
    if (!this.pending) return false;
    if (this.matches(item)) this.clear();
    return true;
  }

  private confirm() {
    const pending=this.pending;
    this.clear();
    if (pending) this.take(pending.item,pending.began);
  }

  clear(reset=false) {
    clearTimeout(this.pending?.timer);
    this.pending=undefined;
    if (reset) this.gain=1;
  }

  // Crossfade over 5 ms. Advance gain only when the media bridge accepts a
  // frame, so retrying a blocked write never applies attenuation twice.
  write(pcm:Buffer,send:(data:Buffer,localChanged:boolean)=>boolean,localGain=1) {
    const target=Math.min(this.pending ? 0.25 : 1,localGain);
    if (target===1 && this.gain===1) return send(pcm,false);
    const frame=Buffer.allocUnsafe(pcm.length);
    let changed=false;
    for(let i=0;i<pcm.length;i+=2) {
      const gain=this.gain+(target-this.gain)*Math.min(1,(i+2)/480);
      const sample=pcm.readInt16LE(i),scaled=Math.round(sample*gain);
      changed ||= scaled!==sample;
      frame.writeInt16LE(scaled,i);
    }
    if (!send(frame,changed && localGain<(this.pending ? .25 : 1))) return false;
    this.gain=target;
    return true;
  }
}
