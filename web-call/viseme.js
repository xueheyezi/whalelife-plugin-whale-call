/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
'use strict';
(() => {
  // No provider phoneme timing is available in the verified event contract.
  // Infer *visible articulation families*, never characters or a transcript.
  // Analysis runs on the page thread, on bounded 32 ms windows with 20 ms
  // hops. The playout processor only reports sample/time spans.
  const RATE=24000,ANALYSIS=12000,WINDOW=384,HOP=240,ORDER=14;
  const REST=0,NEUTRAL=1,OPEN=2,MID=4,FRONT=6,ROUND=7,OH=8,SH=15,HISS=16;
  const windowWeights=Float64Array.from({length:WINDOW},(_,i)=>.54-.46*Math.cos(2*Math.PI*i/(WINDOW-1)));
  const frequencies=Array.from({length:66},(_,i)=>200+i*65);
  const cos=frequencies.map(f=>Float64Array.from({length:ORDER+1},(_,k)=>Math.cos(2*Math.PI*f*k/ANALYSIS)));
  const sin=frequencies.map(f=>Float64Array.from({length:ORDER+1},(_,k)=>Math.sin(2*Math.PI*f*k/ANALYSIS)));
  const fallback=(id=NEUTRAL)=>({id,kind:'fallback'});
  const estimated=id=>({id,kind:'estimated'});
  class AcousticVisemes{
    constructor(){
      this.ring=new Float32Array(WINDOW);this.used=0;this.at=0;this.samples=0;this.pending=null;
      this.x=new Float64Array(WINDOW);this.r=new Float64Array(ORDER+1);
      this.a=new Float64Array(ORDER+1);this.temp=new Float64Array(ORDER+1);
      this.envelope=new Float64Array(frequencies.length);this.peak=0;
    }
    // Accept arbitrary even PCM packet sizes; a downsampling pair may cross
    // packet boundaries. The caller can split a packet across scheduled jobs.
    feed(view,start,end,emit){
      for(let i=start;i<end;i++){
        const v=view.getInt16(i*2,true)/32768;
        this.samples++;
        if(this.pending===null){this.pending=v;continue;}
        const x=(this.pending+v)*.5;this.pending=null;
        this.ring[this.at]=x;this.at=(this.at+1)%WINDOW;this.used++;
        if(this.used===WINDOW||(this.used>WINDOW&&(this.used-WINDOW)%HOP===0)){
          const pose=this.classify();
          // Center the acoustic analysis interval on source samples, not on
          // arrival time. The first available window also covers the onset.
          emit({sample:this.used===WINDOW?0:this.samples-WINDOW,...pose});
        }
      }
    }
    classify(){
      const {ring,x,r,a,temp,envelope}=this;
      let power=0,diff=0,prev=ring[this.at],cross=0;
      for(let i=0;i<WINDOW;i++){
        const v=ring[(this.at+i)%WINDOW],d=v-prev;
        power+=v*v;diff+=d*d;if((v>0)!==(prev>0))cross++;
        x[i]=(v-.94*prev)*windowWeights[i];prev=v;
      }
      const rms=Math.sqrt(power/WINDOW);
      this.peak=Math.max(rms,this.peak*.978);
      if(rms<.0025||rms<Math.max(.003,this.peak*.02))return estimated(REST);
      // Separate noisy frication from *voiced* high-front vowels. A
      // normalized autocorrelation maximum measures periodicity only;
      // the lag itself is neither retained nor exposed. Restrict the
      // search to plausible speech periods and use every second sample.
      const high=diff/Math.max(power,1e-12);
      let periodic=0;
      for(let lag=24;lag<=140;lag+=2){
        let crossPower=0,ap=0,bp=0;
        for(let i=lag;i<WINDOW;i+=2){
          const u=ring[(this.at+i)%WINDOW],v=ring[(this.at+i-lag)%WINDOW];
          crossPower+=u*v;ap+=u*u;bp+=v*v;
        }
        periodic=Math.max(periodic,crossPower/Math.max(1e-12,Math.sqrt(ap*bp)));
      }
      if(periodic<.48&&high>.80&&cross>WINDOW*.19)return estimated(HISS);
      if(periodic<.48&&high>.36&&cross>WINDOW*.095)return estimated(SH);
      if(periodic<.29)return fallback();
      for(let lag=0;lag<=ORDER;lag++){
        let sum=0;for(let i=lag;i<WINDOW;i++)sum+=x[i]*x[i-lag];
        r[lag]=sum;
      }
      if(r[0]<1e-8)return fallback();
      // Stable Levinson-Durbin LPC spectral envelope. No FFT/model/network
      // dependency, and no attempt to identify a speaker's pitch or words.
      a.fill(0);a[0]=1;let error=r[0]*1.0001;
      for(let k=1;k<=ORDER;k++){
        let s=r[k];for(let j=1;j<k;j++)s+=a[j]*r[k-j];
        const reflection=Math.max(-.98,Math.min(.98,-s/error));
        temp.set(a);
        for(let j=1;j<k;j++)a[j]=temp[j]+reflection*temp[k-j];
        a[k]=reflection;error*=1-reflection*reflection;
        if(error<1e-10)return fallback();
      }
      for(let i=0;i<frequencies.length;i++){
        let re=1,im=0;for(let j=1;j<=ORDER;j++){re+=a[j]*cos[i][j];im+=a[j]*sin[i][j];}
        envelope[i]=1/Math.max(1e-10,re*re+im*im);
      }
      const peaks=[];
      for(let i=1;i<envelope.length-1;i++){
        if(envelope[i]>=envelope[i-1]&&envelope[i]>envelope[i+1]){
          // Sub-bin interpolation of the smoothed LPC peak.
          const l=Math.log(envelope[i-1]),m=Math.log(envelope[i]),h=Math.log(envelope[i+1]);
          const shift=Math.max(-.5,Math.min(.5,.5*(l-h)/(l-2*m+h||1)));
          peaks.push({hz:frequencies[i]+shift*65,energy:envelope[i]});
        }
      }
      const low=peaks.filter(p=>p.hz>=230&&p.hz<=1120);
      if(!low.length)return high>.23?estimated(SH):fallback();
      // Formants are the first two resonances, not necessarily the two
      // largest peaks (pre-emphasis often makes F2/F3 stronger than F1).
      const lowPeak=Math.max(...low.map(p=>p.energy));
      const first=low.find(p=>p.energy>=lowPeak*.08);
      const secondPeaks=peaks.filter(p=>p.hz>=Math.max(740,first.hz+300)&&p.hz<=3100);
      if(!secondPeaks.length)return first.hz<500?fallback(ROUND):fallback();
      const secondPeak=Math.max(...secondPeaks.map(p=>p.energy));
      const second=secondPeaks.find(p=>p.energy>=secondPeak*.10);
      const f1=first.hz,f2=second.hz;
      if(f1>=650)return estimated(OPEN);
      if(f1<455&&f2>=1750)return estimated(FRONT);
      if(f2<1420)return estimated(f1<480?ROUND:OH);
      if(f1>=515)return estimated(f2>=1850?MID:OPEN);
      if(f2>=2050)return estimated(FRONT);
      return estimated(MID);
    }
  }

  // Tracks only numeric, bounded cues for one generation. Incoming audio is
  // processed asynchronously after forwarding it to the playout worklet.
  // If CPU is behind, close/fallback instead of delaying audio or inventing
  // a timeline. Queue bound is independent of the audio ring.
  class LiveTrack{
    constructor(schedule=fn=>setTimeout(fn,0),cancel=id=>clearTimeout(id)){
      this.schedule=schedule;this.cancel=cancel;this.turn=0;this.minimum=0;
      this.job=null;this.generation=0;this.reset();
    }
    reset(){
      if(this.job!==null)this.cancel(this.job);
      this.job=null;this.generation++;
      this.queue=[];this.queued=0;this.cues=[];this.spans=[];this.inference=null;
      this.valid=false;this.ended=false;this.failed=false;this.paused=true;this.total=0;
    }
    begin(turn){
      if(!Number.isInteger(turn)||turn<1||turn>0xffffffff||turn<this.minimum||turn<this.turn)return false;
      if(turn===this.turn&&this.valid)return !this.ended;
      this.reset();this.turn=turn;this.valid=true;this.inference=new AcousticVisemes();return true;
    }
    clear(turn=0xffffffff){
      if(!Number.isInteger(turn)||turn<this.minimum||turn<this.turn)return;
      this.minimum=turn;this.turn=turn;this.reset();
    }
    enqueue(turn,pcm){
      if(!(pcm instanceof ArrayBuffer)||!pcm.byteLength||pcm.byteLength%2||!this.begin(turn)||this.failed)return;
      const count=pcm.byteLength/2;
      this.total+=count;
      if(this.total>RATE*600||this.queued+count>RATE*5){
        this.queue=[];this.queued=0;this.failed=true;this.cues=[];
        if(this.job!==null)this.cancel(this.job);this.job=null;return;
      }
      this.queue.push({view:new DataView(pcm),at:0});this.queued+=count;this.scheduleJob();
    }
    scheduleJob(){
      if(this.job!==null||!this.queue.length||this.failed)return;
      const generation=this.generation;
      this.job=this.schedule(()=>{
        if(generation!==this.generation)return;
        this.job=null;this.run();this.scheduleJob();
      });
    }
    run(){
      // At most four 20 ms analysis hops per callback; typical network
      // packets require one job; long bursts yield back to socket/UI events.
      let budget=HOP*2*4;
      while(budget&&this.queue.length&&!this.failed){
        const item=this.queue[0],end=Math.min(item.view.byteLength/2,item.at+budget),count=end-item.at;
        this.inference.feed(item.view,item.at,end,cue=>this.cues.push(cue));
        item.at=end;this.queued-=count;budget-=count;
        if(end===item.view.byteLength/2)this.queue.shift();
      }
    }
    clock(m){
      if(!this.valid||this.ended||m?.turnId!==this.turn)return;
      if(m.type==='playhead_pause'){this.paused=true;return;}
      if(m.type!=='playhead')return;
      const {fromFrame,toFrame,fromSample,toSample}=m;
      if(!Number.isSafeInteger(fromFrame)||!Number.isSafeInteger(toFrame)||
         ![fromSample,toSample].every(Number.isFinite)||fromFrame<0||toFrame<=fromFrame||
         fromSample<0||toSample<fromSample||toSample>this.total+1)return;
      const last=this.spans.at(-1);
      if(last&&(fromFrame<last.toFrame||fromSample<last.toSample-.01))return;
      this.spans.push({fromFrame,toFrame,fromSample,toSample});this.paused=false;
      // Retain a few seconds of output clock history, not raw audio.
      if(this.spans.length>512)this.spans.splice(0,this.spans.length-512);
      const earliest=this.spans[0].fromSample;
      while(this.cues.length>2&&this.cues[1].sample<earliest)this.cues.shift();
    }
    finish(turn){
      if(turn!==this.turn)return;
      this.ended=true;this.paused=true;
      // No raw PCM is retained after playback; if a short final packet has
      // not been analyzed it safely falls back instead of inventing a cue.
      if(this.job!==null)this.cancel(this.job);
      this.job=null;this.queue=[];this.queued=0;this.inference=null;
    }
    outputFrame(ctx){
      let ts;try{ts=ctx.getOutputTimestamp?.()?.contextTime;}catch{/* older/suspended browser */}
      const time=Number.isFinite(ts)?ts:ctx.currentTime-Math.max(0,ctx.baseLatency||0)-Math.max(0,ctx.outputLatency||0);
      return time*ctx.sampleRate;
    }
    outputEnded(ctx){
      const last=this.spans.at(-1);
      return this.ended&&(!last||this.outputFrame(ctx)>=last.toFrame);
    }
    pose(ctx){
      if(!this.valid||ctx.state!=='running'||!Number.isFinite(ctx.sampleRate))return {id:REST,kind:'idle'};
      const frame=this.outputFrame(ctx);
      if(!Number.isFinite(frame))return {id:REST,kind:'idle'};
      let span;
      for(let i=this.spans.length-1;i>=0;i--){
        const s=this.spans[i];
        if(frame>=s.fromFrame&&frame<s.toFrame){span=s;break;}
        if(frame>=s.toFrame)break;
      }
      if(!span){
        const last=this.spans.at(-1);
        // Worklet batches clocks up to 10 ms. Hold the last *consumed*
        // position briefly, never advance it through an underrun.
        if(last&&!this.paused&&!this.ended&&frame>=last.toFrame&&frame-last.toFrame<=ctx.sampleRate*.015)
          span=last;
        else return {id:REST,kind:'idle'};
      }
      const sample=span.fromSample+(span.toSample-span.fromSample)*Math.min(1,(frame-span.fromFrame)/(span.toFrame-span.fromFrame));
      if(this.failed||!this.cues.length)return fallback();
      let lo=0,hi=this.cues.length;
      while(lo<hi){const mid=(lo+hi)>>1;if(this.cues[mid].sample<=sample)lo=mid+1;else hi=mid;}
      if(!lo||sample-this.cues[lo-1].sample>RATE*.065)return fallback();
      return this.cues[lo-1];
    }
  }
  globalThis.WhaleViseme={AcousticVisemes,LiveTrack,RATE};
})();
