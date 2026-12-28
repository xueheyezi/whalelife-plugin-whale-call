/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
'use strict';
(() => {
  const id=name=>document.getElementById(name);
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const blink=id('blink'),lips=id('lips'),smile=lips.getAttribute('d');
  const clamp=v=>Math.max(0,Math.min(1,v));
  const mix=(a,b,t)=>Math.round(a+(b-a)*t);
  let blinkTimer,blinkFrame,speechFrame,source;
  const taps=new WeakMap();

  // Two independent lid contours follow the tilted face. The iris and hair
  // stay in place. The upper lid travels farther and faster than the lower.
  function eyelids(p){
    blink.setAttribute('visibility',p<.05?'hidden':'visible');
    if(p<.05)return;
    const at=(a,b)=>mix(a,b,p);
    const a=at(526,527),b=at(479,503),c=at(440,466),d=at(440,441);
    const left='M780 '+a+' C798 '+at(463,520)+' 841 '+at(431,484)+' 891 '+b;
    const right='M981 '+c+' C1013 '+at(386,438)+' 1075 '+at(382,441)+' 1116 '+d;
    id('leftLid').setAttribute('d',left+' V426 H756 V535 Z');
    id('rightLid').setAttribute('d',right+' L1140 438 V370 H961 Z');
    id('lowerLids').setAttribute('d',
      'M767 '+at(533,510)+' Q821 '+at(581,492)+' 900 '+at(511,494)+' V555 H760Z '+
      'M976 '+at(482,455)+' Q1050 '+at(517,430)+' 1122 '+at(442,430)+' V490 H976Z');
    id('creases').setAttribute('d','M805 '+at(461,490)+' Q829 '+at(435,472)+' 863 '+at(456,477)+
      ' M998 '+at(409,433)+' Q1037 '+at(381,411)+' 1080 '+at(399,423));
    id('lashes').setAttribute('d',
      left+' C845 '+at(445,493)+' 812 '+at(481,540)+' 767 '+(a+6)+
      ' Q780 '+(a+2)+' 780 '+a+'Z '+
      right+' Q1122 '+(d+1)+' 1130 '+(d-5)+
      ' C1101 '+at(437,473)+' 1030 '+at(366,438)+' 981 '+c+'Z '+
      'M783 '+a+'l-7 -6 20 4Z M1101 '+(d+4)+'l15 -12 -6 13Z');
  }
  function scheduleBlink(second=false,first=false){
    const delay=first?540:second?175:2100+Math.random()*2300;
    blinkTimer=setTimeout(()=>{
      const start=performance.now();
      const tick=now=>{
        const t=Math.max(0,now-start);
        const p=t<80?clamp(t/80):clamp((262-t)/130);
        eyelids(p*p*(3-2*p));
        if(t<262)blinkFrame=requestAnimationFrame(tick);
        else scheduleBlink(!second&&Math.random()<.13);
      };
      blinkFrame=requestAnimationFrame(tick);
    },delay);
  }

  // Each row is jaw opening, half-width, lip rounding and upper teeth.
  // Visually similar sounds share a pose. The tilted smile is the rest pose.
  const rest=[0,32,0,0],aa=[1,39,.08,.22],eh=[.55,37,.10,.40],
    ee=[.28,41,0,.88],oh=[.78,25,.88,0],oo=[.47,18,1,0],
    hiss=[.17,34,.10,1],sh=[.26,26,.64,.84],teeth=[.15,29,.05,1],
    tongue=[.32,34,.11,.64],neutral=[.43,32,.2,.32];
  const shapes=[rest,neutral,aa,oh,eh,neutral,ee,oo,oh,oh,oo,aa,
    neutral,sh,tongue,sh,hiss,sh,teeth,tongue,neutral,rest];
  const jaw=rest.slice();
  const teethPath=id('teeth');
  const mode=id('motion');
  let manual=true,mouthSource=null;
  function enabled(){return manual??!reduced.matches;}
  function showMouthSource(kind){
    if(kind!==mouthSource){mouthSource=kind;mode.setAttribute('data-mouth-source',kind);}
    if(enabled()){
      const note={timed:'标注时间轴回放',estimated:'实时声学估计（非逐字）',
        fallback:'低置信度简化口型',acoustic:'实时声学粗略口型'}[kind];
      const title='关闭眨眼和口型'+(note?' · '+note:'');
      if(mode.title!==title)mode.title=title;
    }
  }

  function paintMouth(){
    const [open,half,round,tooth]=jaw;
    if(open<.04){
      if(lips.getAttribute('d')!==smile)lips.setAttribute('d',smile);
      teethPath.setAttribute('opacity','0');
      return;
    }
    const w=Math.round(half),side=Math.round(4+round*14);
    const top=Math.round(11-17*open-round*6);
    const bottom=top+Math.round(open*56+2);
    const flat=Math.round(w*(.34+.28*round));
    // Keep the upper lip near the nose and drop the jaw; rounded vowels
    // close at both corners while an /i/ exposes more of the upper teeth.
    lips.setAttribute('d','M-'+w+' '+side+
      ' Q-'+flat+' '+top+' 0 '+top+' T'+w+' '+side+
      ' C'+w+' '+bottom+' '+flat+' '+bottom+' 0 '+bottom+
      ' S-'+w+' '+bottom+' -'+w+' '+side+'Z');
    teethPath.setAttribute('d','M-'+w+' -12H'+w+' V'+(top+2)+' Q0 '+(top+10)+' -'+w+' '+(top+2)+'Z');
    teethPath.setAttribute('opacity',String(tooth));
  }
  function closeMouth(){
    cancelAnimationFrame(speechFrame);
    for(let i=0;i<4;i++)jaw[i]=rest[i];
    paintMouth();
  }

  // Synthesis cues use the audio clock, even if the UI misses a frame.
  // Start moving into the next sound a little before its acoustic onset.
  function timedPose(track,ctx){
    const clock=ctx.getOutputTimestamp?.().contextTime??ctx.currentTime;
    const now=(clock-track.startTime)*1000+24;
    const cues=track.cues;
    while(track.cursor+1<cues.length&&cues[track.cursor+1][0]<=now)track.cursor++;
    return track.cursor<0?rest:shapes[cues[track.cursor][1]]??rest;
  }

  // Live duplex PCM has no viseme track. Estimate the visible articulation
  // from relative spectral energy, ignoring the microphone and text.
  function acousticPose(source){
    const {meter,buffer,bins}=source;
    meter.getFloatTimeDomainData(buffer);
    let power=0;
    for(const x of buffer)power+=x*x;
    const rms=Math.sqrt(power/buffer.length);
    source.gain=.46+.60*clamp((Math.sqrt(rms)-.065)*3.9);
    if(rms<.004)return rest;
    meter.getFloatFrequencyData(bins);
    let low=0,mid=0,front=0,noise=0;
    const hz=meter.context.sampleRate/buffer.length;
    for(let i=Math.ceil(115/hz);i<bins.length&&i*hz<=7800;i++){
      const energy=10**(bins[i]/10);
      if(i*hz<500)low+=energy;
      else if(i*hz<1100)mid+=energy;
      else if(i*hz<2650)front+=energy;
      else noise+=energy;
    }
    const speech=low+mid+front;
    if(noise>speech*.65)return hiss;
    if(noise>speech*.24)return sh;
    if(front>mid*1.4&&front>low*.11)return ee;
    if(low>mid*6&&front<low*.06)return oo;
    if(mid>low*1.32)return aa;
    if(front>mid*.65)return eh;
    return speech>0?oh:neutral;
  }
  function follow(){
    if(!source||!enabled()||document.hidden)return;
    const {ctx,track,live}=source;
    let last=performance.now()-16;
    function read(now){
      if(ctx.state!=='running'){
        showMouthSource('idle');
        closeMouth();
        if(ctx.state!=='closed')speechFrame=requestAnimationFrame(read);
        return;
      }
      const cue=live?.pose(ctx);
      const pose=track?timedPose(track,ctx):live?(shapes[cue?.id]??rest):acousticPose(source);
      showMouthSource(track?'timed':live?(cue?.kind??'idle'):'acoustic');
      const dt=Math.max(0,Math.min(80,now-last));last=now;
      const blend=1-Math.exp(-dt/(pose===rest?17:25));
      for(let i=0;i<4;i++){
        const goal=!track&&!live&&i===0?pose[i]*source.gain:pose[i];
        jaw[i]+=(goal-jaw[i])*blend;
      }
      paintMouth();
      if(live?.ended&&live.outputEnded(ctx)){showMouthSource('idle');closeMouth();return;}
      speechFrame=requestAnimationFrame(read);
    }
    speechFrame=requestAnimationFrame(read);
  }
  function stop(){
    source=null;
    showMouthSource('idle');
    closeMouth();
  }
  function start(node,track){
    stop();
    if(!node?.context)return;
    try{
      if(track?.cues?.length){
        source={ctx:node.context,track:{...track,cursor:-1}};
      }else if(track?.live){
        source={ctx:node.context,live:track.live};
      }else{
        // The analyser is a tap, never in series with audio output.
        if(!taps.has(node)){
          const meter=node.context.createAnalyser();
          meter.fftSize=node.context.sampleRate>64000?2048:1024;
          meter.smoothingTimeConstant=.22;
          node.connect(meter);
          taps.set(node,{ctx:node.context,meter,buffer:new Float32Array(meter.fftSize),
            bins:new Float32Array(meter.frequencyBinCount)});
        }
        source=taps.get(node);
      }
      follow();
    }catch{stop();}
  }
  function syncMotion(){
    clearTimeout(blinkTimer);cancelAnimationFrame(blinkFrame);
    eyelids(0);closeMouth();
    const on=enabled();
    mode.setAttribute('aria-pressed',String(on));
    id('motionLabel').textContent=on?'表情开':'表情关';
    mode.title=on?'关闭眨眼和口型':'开启眨眼和口型';
    showMouthSource('idle');
    if(on&&!document.hidden){scheduleBlink(false,true);follow();}
  }
  function setEnabled(on){manual=on;syncMotion();}
  mode.hidden=false;
  mode.addEventListener('click',()=>setEnabled(!enabled()));
  window.whaleFace={start,stop,setEnabled};
  document.addEventListener('visibilitychange',syncMotion);
  reduced.addEventListener?.('change',()=>{manual=!reduced.matches;syncMotion();});
  syncMotion();
})();
