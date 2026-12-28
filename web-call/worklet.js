/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
const CAPTURE_RATE=16000,PLAY_RATE=24000,FRAME=320,CAPACITY=PLAY_RATE*30;
const clamp=x=>Math.max(-1,Math.min(1,Number.isFinite(x)?x:0));

// Continuous fourth-order low-pass before downsampling. Two Butterworth
// sections prevent the linear interpolator from folding high-band noise
// into the speech band at 44.1/48/96 kHz.
class LowPass{
  constructor(rate,q){
    const w=2*Math.PI*6800/rate,c=Math.cos(w),a=Math.sin(w)/(2*q),d=1+a;
    this.b0=(1-c)/(2*d);this.b1=(1-c)/d;this.b2=this.b0;
    this.a1=-2*c/d;this.a2=(1-a)/d;this.z1=0;this.z2=0;
  }
  step(x){
    const y=this.b0*x+this.z1;
    this.z1=this.b1*x-this.a1*y+this.z2;this.z2=this.b2*x-this.a2*y;
    return y;
  }
}

class WhaleCapture extends AudioWorkletProcessor{
  constructor(){
    super();
    this.filters=sampleRate>CAPTURE_RATE?[new LowPass(sampleRate,.5411961),new LowPass(sampleRate,1.306563)]:[];
    this.step=sampleRate/CAPTURE_RATE;this.index=-1;this.next=0;this.previous=0;
    this.data=new ArrayBuffer(FRAME*2);this.view=new DataView(this.data);this.used=0;this.energy=0;
  }
  sample(value){
    const x=clamp(value);
    this.view.setInt16(this.used*2,Math.round(x<0?x*32768:x*32767),true);
    this.energy+=x*x;
    if(++this.used===FRAME){
      const pcm=this.data,rms=Math.min(1,Math.sqrt(this.energy/FRAME));
      this.port.postMessage({type:'capture',pcm,rms},[pcm]);
      this.data=new ArrayBuffer(FRAME*2);this.view=new DataView(this.data);this.used=0;this.energy=0;
    }
  }
  process(inputs,outputs){
    // This processor never monitors the microphone through the speakers.
    for(const output of outputs)for(const channel of output)channel.fill(0);
    const input=inputs[0]?.[0];
    if(!input)return true;
    for(const value of input){
      let x=clamp(value);for(const filter of this.filters)x=filter.step(x);
      this.index++;
      if(this.index===0){this.previous=x;this.sample(x);this.next=this.step;continue;}
      while(this.next<=this.index+1e-8){
        const fraction=Math.max(0,Math.min(1,this.next-(this.index-1)));
        this.sample(this.previous+(x-this.previous)*fraction);
        this.next+=this.step;
      }
      this.previous=x;
    }
    return true;
  }
}

class WhalePlayback extends AudioWorkletProcessor{
  constructor(){
    super();
    this.ring=new Float32Array(CAPACITY);this.read=0;this.size=0;this.fraction=0;this.step=PLAY_RATE/sampleRate;
    this.turnId=0;this.minimum=0;this.running=false;this.flushed=false;this.first=false;this.drained=false;
    this.prebufferMs=40;this.underruns=0;
    this.last=0;this.fade=0;this.fadeTotal=Math.max(1,Math.round(sampleRate*.003));this.fadeFrom=0;
    this.consumed=0;this.frameClock=0;this.span=null;this.clockActive=false;this.consuming=false;
    this.rendering=false;this.drainPending=false;
    this.port.onmessage=event=>this.message(event.data);
  }
  reset(turnId,fade){
    if(fade){this.fadeFrom=this.last;this.fade=this.fadeFrom===0?0:this.fadeTotal;}
    else this.fade=0;
    this.turnId=turnId;this.read=this.size=this.fraction=0;this.running=this.flushed=this.first=this.drained=false;
    this.consumed=0;this.span=null;this.clockActive=this.consuming=this.drainPending=false;
  }
  message(m){
    if(m?.type==='profile'){
      if([40,80,120].includes(m.prebufferMs)){
        this.prebufferMs=m.prebufferMs;this.underruns=0;
      }
      return;
    }
    if(!m || !Number.isInteger(m.turnId) || m.turnId<0 || m.turnId>0xffffffff)return;
    if(m.type==='clear'){
      if(m.turnId<this.minimum)return;
      this.minimum=m.turnId;this.reset(m.turnId,true);
      this.port.postMessage({type:'cleared',turnId:m.turnId,requestId:m.requestId});
      return;
    }
    if(m.turnId<this.minimum || m.turnId<this.turnId)return;
    if(m.turnId>this.turnId)this.reset(m.turnId,true);
    if(m.type==='flush'){
      this.flushed=true;
      if(!this.size)this.notifyDrained();
      return;
    }
    if(m.type!=='audio'||!(m.pcm instanceof ArrayBuffer)||m.pcm.byteLength<2||m.pcm.byteLength%2)return;
    if(this.flushed||this.drained)return;
    const view=new DataView(m.pcm),count=view.byteLength/2;
    if(count>CAPACITY-this.size){this.port.postMessage({type:'overflow',turnId:this.turnId});return;}
    let write=(this.read+this.size)%CAPACITY;
    for(let i=0;i<count;i++){this.ring[write]=view.getInt16(i*2,true)/32768;write=(write+1)%CAPACITY;}
    this.size+=count;
  }
  notifyDrained(){
    if(!this.flushed||this.size||this.drained)return;
    this.drained=true;this.running=false;
    if(this.rendering)this.drainPending=true;
    else{this.pauseClock();this.port.postMessage({type:'drained',turnId:this.turnId});}
  }
  starved(){
    if(!this.running)return;
    this.running=false;
    if(this.flushed)return;
    if(++this.underruns>=2){
      this.underruns=0;
      if(this.prebufferMs<120){
        this.prebufferMs+=40;
        this.port.postMessage({type:'jitter',prebufferMs:this.prebufferMs});
      }
    }
  }
  render(){
    this.consuming=false;
    if(this.fade){
      const value=this.fadeFrom*this.fade/this.fadeTotal;
      this.fade--;return value;
    }
    if(!this.running){
      if(this.size>=this.prebufferMs*24||(this.flushed&&this.size))this.running=true;
      else{this.notifyDrained();return 0;}
    }
    if(!this.size || (this.size<2&&!this.flushed)){
      this.starved();this.notifyDrained();return 0;
    }
    const a=this.ring[this.read],b=this.size>1?this.ring[(this.read+1)%CAPACITY]:a;
    this.consuming=true;
    const value=a+(b-a)*this.fraction;
    if(!this.first&&value!==0){
      this.first=true;this.port.postMessage({type:'first_audio',turnId:this.turnId});
    }
    this.fraction+=this.step;
    const consume=Math.min(this.size,Math.floor(this.fraction));
    this.read=(this.read+consume)%CAPACITY;this.size-=consume;this.fraction-=consume;
    this.consumed+=consume;
    if(!this.size){this.starved();this.fraction=0;this.notifyDrained();}
    return value;
  }
  sendClock(){
    if(!this.span)return;
    this.port.postMessage({type:'playhead',turnId:this.turnId,...this.span});
    this.span=null;
  }
  pauseClock(){
    this.sendClock();
    if(this.clockActive)this.port.postMessage({type:'playhead_pause',turnId:this.turnId});
    this.clockActive=false;
  }
  clockSpan(fromFrame,toFrame,fromSample,toSample){
    // Only actual consumed source samples are clocked. Rendering silence
    // while buffering, fading a retired turn, and starving do not advance.
    if(this.span&&this.span.toFrame!==fromFrame)this.sendClock();
    if(this.span){this.span.toFrame=toFrame;this.span.toSample=toSample;}
    else this.span={fromFrame,toFrame,fromSample,toSample};
    if(!this.clockActive||this.span.toFrame-this.span.fromFrame>=sampleRate*.010)this.sendClock();
    this.clockActive=true;
  }
  process(_inputs,outputs){
    const channels=outputs[0]??[];
    if(!channels.length)return true;
    const base=typeof currentFrame==='number'?currentFrame:this.frameClock;
    let start=-1,from=0,to=0;
    this.rendering=true;
    for(let i=0;i<channels[0].length;i++){
      const before=this.consumed+this.fraction;
      const value=this.last=clamp(this.render());
      for(const channel of channels)channel[i]=value;
      if(this.consuming){
        if(start<0){start=i;from=before;}
        to=this.consumed+this.fraction;
      }else if(start>=0){
        this.clockSpan(base+start,base+i,from,to);start=-1;this.pauseClock();
      }else if(this.clockActive)this.pauseClock();
    }
    if(start>=0)this.clockSpan(base+start,base+channels[0].length,from,to);
    this.frameClock=base+channels[0].length;this.rendering=false;
    if(this.drainPending){this.drainPending=false;this.pauseClock();this.port.postMessage({type:'drained',turnId:this.turnId});}
    return true;
  }
}
registerProcessor('whale-capture',WhaleCapture);
registerProcessor('whale-playback',WhalePlayback);
