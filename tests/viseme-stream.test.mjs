/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import vm from 'node:vm';

const sources=Object.fromEntries(await Promise.all(['app','face','viseme','worklet'].map(async name=>
  [name,await readFile(new URL('../web-call/'+name+'.js',import.meta.url),'utf8')])));
const skin=['../.artifacts/whale-skin/','../../whale-skin/'].map(dir=>new URL(dir,import.meta.url))
  .find(dir=>existsSync(new URL('spoken.wav',dir))&&existsSync(new URL('spoken.txt',dir)))??new URL('../.artifacts/whale-skin/',import.meta.url);
const wavURL=new URL('spoken.wav',skin);
const oracleURL=new URL('spoken.txt',skin);
const hasFixture=existsSync(wavURL)&&existsSync(oracleURL);
const family=id=>id===0||id===21?'closed':id===2||id===11?'open':id===4?'mid':
  id===6?'front':[3,7,8,9,10].includes(id)?'round':[13,15,16,17,18].includes(id)?'frication':'other';
const sampleBuffer=(samples,start=0,end=samples.length)=>{
  const data=new ArrayBuffer((end-start)*2),v=new DataView(data);
  for(let i=start;i<end;i++)v.setInt16((i-start)*2,samples[i],true);
  return data;
};
function fixturePCM(buffer){
  assert.equal(buffer.toString('ascii',0,4),'RIFF');assert.equal(buffer.toString('ascii',8,12),'WAVE');
  let rate,pcm;
  for(let i=12;i+8<=buffer.length;){
    const tag=buffer.toString('ascii',i,i+4),n=buffer.readUInt32LE(i+4);
    if(tag==='fmt '){
      assert.equal(buffer.readUInt16LE(i+8),1);assert.equal(buffer.readUInt16LE(i+10),1);
      rate=buffer.readUInt32LE(i+12);assert.equal(buffer.readUInt16LE(i+22),16);
    }else if(tag==='data')pcm=buffer.subarray(i+8,i+8+n);
    i+=8+n+(n%2);
  }
  assert.ok(pcm&&rate===16000);
  const count=pcm.length/2,output=new Int16Array(Math.floor(count*24000/rate));
  for(let i=0;i<output.length;i++){
    const p=i*rate/24000,j=Math.floor(p),a=pcm.readInt16LE(j*2),b=pcm.readInt16LE(Math.min(j+1,count-1)*2);
    output[i]=Math.round(a+(b-a)*(p-j));
  }
  // Same leading digital-silence policy as DirectSession; inference
  // receives only the actual transmitted samples, not the removed prefix.
  let trim=0;while(trim<Math.min(4800,output.length)&&output[trim]===0)trim++;
  return {samples:output.subarray(trim),trim};
}
const round=x=>Math.round(x*100)/100;
test('live estimator is a local whitelisted module loaded before face/app, with no server timing schema change',async()=>{
  const [html,server,build]=await Promise.all(['../web-call/index.html','../src/direct-server.ts','../scripts/build.mjs']
    .map(file=>readFile(new URL(file,import.meta.url),'utf8')));
  const script=name=>html.indexOf('src="/'+name+'.js"');
  assert.ok(script('viseme')>=0&&script('viseme')<script('face')&&script('face')<script('app'));
  assert.match(server,/'\/viseme\.js':\{file:'viseme\.js',mime:'text\/javascript; charset=utf-8'\}/);
  assert.ok(build.includes("'web-call/viseme.js'"));
  assert.doesNotMatch(sources.viseme,/\b(?:fetch|WebSocket|localStorage|sessionStorage|indexedDB)\b/);
});
function runtime(rate){
  const wire=[],elements=new Map(),nodes=[],sockets=[],frames=new Map(),jobs=new Map(),tracks=[],docEvents=new Map();
  let next=0,now=0,outputFrame=0,inferenceMs=0,workletMs=0,clockMessages=0,faceMoves=0;
  const element=id=>{
    if(!elements.has(id)){
      const attrs=new Map([['d','rest']]),handlers=new Map();
      elements.set(id,{dataset:{},parentElement:{dataset:{}},value:id==='eot'?'server':id==='buffer'?'40':'',
        checked:id==='barge',handlers,getAttribute:k=>attrs.get(k),setAttribute:(k,v)=>attrs.set(k,v),
        addEventListener:(type,fn)=>handlers.set(type,fn)});
    }
    return elements.get(id);
  };
  class Socket{
    static OPEN=1;
    constructor(){this.readyState=1;this.bufferedAmount=0;this.handlers=new Map();sockets.push(this);}
    addEventListener(type,fn){this.handlers.set(type,fn);}
    send(data){if(typeof data==='string')wire.push(JSON.parse(data));}
    emit(type,event={}){this.handlers.get(type)?.(event);}
    msg(data){this.emit('message',{data:JSON.stringify(data)});}
    audio(turn,pcm){
      const packet=new ArrayBuffer(pcm.byteLength+4);new DataView(packet).setUint32(0,turn,true);
      new Uint8Array(packet,4).set(new Uint8Array(pcm));this.emit('message',{data:packet});
    }
    close(){this.readyState=3;}
  }
  class Context{
    constructor(){this.state='running';this.sampleRate=rate;this.currentTime=0;this.destination={};
      this.audioWorklet={addModule:async()=>{}};}
    getOutputTimestamp(){return {contextTime:outputFrame/rate};}
    resume(){return Promise.resolve();}close(){this.state='closed';return Promise.resolve();}
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
  }
  const classes=new Map(),audio=vm.createContext({sampleRate:rate,Float32Array,ArrayBuffer,DataView,
    AudioWorkletProcessor:class{
      constructor(){this.port={postMessage:()=>{}};}
    },registerProcessor:(name,ctor)=>classes.set(name,ctor)});
  vm.runInContext(sources.worklet,audio);
  class Worklet{
    constructor(context,name){
      this.name=name;this.context=context;this.processor=new (classes.get(name))();nodes.push(this);
      this.port={postMessage:data=>this.processor.port.onmessage?.({data})};
      this.processor.port.postMessage=data=>{
        if(data.type.startsWith('playhead'))clockMessages++;
        this.port.onmessage?.({data});
      };
    }
    connect(){}disconnect(){}
  }
  const location={hash:'#token='+'x'.repeat(43),hostname:'127.0.0.1',host:'127.0.0.1:6130',
    protocol:'http:',origin:'http://127.0.0.1:6130'};
  const sandbox=vm.createContext({URL,URLSearchParams,ArrayBuffer,DataView,Float32Array,Float64Array,Uint8Array,
    location,history:{replaceState(){location.hash='';}},
    AudioContext:Context,AudioWorkletNode:Worklet,WebSocket:Socket,
    matchMedia:()=>({matches:false,addEventListener(){}}),addEventListener(){},
    document:{getElementById:element,hidden:false,addEventListener(type,fn){
      if(!docEvents.has(type))docEvents.set(type,[]);docEvents.get(type).push(fn);
    }},
    navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){}}]})}},
    performance:{now:()=>now},
    setTimeout(fn,ms){const key=++next;jobs.set(key,{fn,ms});return key;},
    clearTimeout:key=>jobs.delete(key),setInterval(){},
    requestAnimationFrame(fn){const key=++next;frames.set(key,fn);return key;},
    cancelAnimationFrame:key=>frames.delete(key)});
  sandbox.window=sandbox;
  vm.runInContext(sources.viseme,sandbox);
  const Base=sandbox.WhaleViseme.LiveTrack;
  sandbox.WhaleViseme.LiveTrack=class extends Base{
    constructor(){super();tracks.push(this);}
    run(){const start=performance.now();try{super.run();}finally{inferenceMs+=performance.now()-start;}}
  };
  vm.runInContext(sources.face,sandbox);vm.runInContext(sources.app,sandbox);
  const ws=sockets[0];
  const runJobs=()=>{
    let guard=0;
    while([...jobs.values()].some(job=>job.ms===0)){
      assert.ok(++guard<10000);
      for(const [key,job] of [...jobs]){
        if(job.ms!==0)continue;jobs.delete(key);job.fn();
      }
    }
  };
  const shape=()=>element('lips').getAttribute('d');
  const repaint=()=>{
    const pending=[...frames.values()];frames.clear();pending.forEach(fn=>fn(now));
    if(shape()!=='rest')faceMoves++;
  };
  const render=(count=128,latencyMs=8)=>{
    const node=nodes.find(n=>n.name==='whale-playback'),p=node.processor,out=new Float32Array(count);
    const start=performance.now();p.process([],[[out]]);workletMs+=performance.now()-start;
    now=p.frameClock/rate*1000;node.context.currentTime=now/1000;
    outputFrame=Math.max(0,p.frameClock-Math.round(rate*latencyMs/1000));
    repaint();return out;
  };
  const start=async()=>{
    ws.emit('open');ws.msg({type:'ready',personaName:'fixture',maxSeconds:60,eotMode:'server'});
    element('start').handlers.get('click')();
    for(let i=0;i<20&&!wire.some(m=>m.type==='start');i++)await Promise.resolve();
    assert.ok(wire.some(m=>m.type==='start'));ws.msg({type:'event',kind:'ready',turnId:0});
  };
  const event=(kind,turnId)=>ws.msg({type:'event',kind,turnId});
  const play=()=>nodes.find(n=>n.name==='whale-playback');
  const capture=rms=>nodes.find(n=>n.name==='whale-capture').port.onmessage({data:{type:'capture',pcm:new ArrayBuffer(640),rms}});
  const track=()=>tracks.at(-1);
  const hide=hidden=>{sandbox.document.hidden=hidden;for(const fn of docEvents.get('visibilitychange')??[])fn();};
  const blink=()=>{const pending=[...jobs].find(([,job])=>job.ms===540);assert.ok(pending);
    jobs.delete(pending[0]);pending[1].fn();};
  return {start,event,ws,element,wire,runJobs,render,shape,play,capture,track,repaint,sandbox,
    hide,blink,setOutput:frame=>{outputFrame=frame;},stats:()=>({inferenceMs,workletMs,clockMessages,faceMoves})};
}

test('actual app/worklet/face path: variable packet sizes, playhead consumption, underrun and immediate generation isolation',async()=>{
  for(const rate of [44100,48000]){
    const f=runtime(rate);await f.start();f.event('speaking',1);
    // Independent artificial voiced source, not a stored mouth schedule.
    const samples=Int16Array.from({length:4800},(_,i)=>Math.round(4000*Math.sin(i*.095)+1800*Math.sin(i*.23)));
    f.ws.audio(1,sampleBuffer(samples,0,341));f.runJobs();
    assert.ok(f.render(256).every(n=>n===0));assert.equal(f.shape(),'rest');
    f.ws.audio(1,sampleBuffer(samples,341,1703));f.runJobs();
    assert.ok(f.render(128).some(n=>n!==0));assert.equal(f.track().turn,1);
    for(let i=0;i<25;i++)f.render();
    assert.ok(f.stats().faceMoves>0);
    assert.ok(['estimated','fallback'].includes(f.element('motion').getAttribute('data-mouth-source')));
    for(let i=0;i<100;i++)f.render();
    assert.equal(f.track().paused,true);assert.equal(f.track().pose(f.play().context).kind,'idle');
    const before=f.play().processor.consumed;
    f.ws.audio(1,sampleBuffer(samples,1703,4800));f.runJobs();
    for(let i=0;i<12;i++)f.render();
    assert.ok(f.play().processor.consumed>before);
    const old=f.track().turn;f.element('interrupt').handlers.get('click')();
    assert.equal(f.shape(),'rest');assert.equal(f.track().valid,false);
    assert.equal(f.element('motion').getAttribute('data-mouth-source'),'idle');
    f.ws.audio(old,sampleBuffer(samples,0,2000));
    f.track().clock({type:'playhead',turnId:old,fromFrame:0,toFrame:10,fromSample:0,toSample:10});
    assert.equal(f.track().valid,false);assert.equal(f.play().processor.size,0);
    f.event('speaking',3);f.ws.audio(3,sampleBuffer(samples,0,2200));f.runJobs();
    for(let i=0;i<10;i++)f.render();
    assert.equal(f.track().turn,3);assert.ok(f.track().valid);
    // Natural barge-in: five real VAD capture messages clear the output and
    // mouth locally without waiting for server cancellation.
    for(let i=0;i<4;i++)f.capture(.2);
    assert.equal(f.track().valid,true);
    f.capture(.2);
    assert.equal(f.shape(),'rest');assert.equal(f.track().valid,false);
    assert.ok(f.wire.some(m=>m.type==='interrupt'&&m.source==='barge_in'));
    f.event('speaking',5);f.ws.audio(5,sampleBuffer(samples,0,2200));f.runJobs();
    f.event('listening',5);for(let i=0;i<100;i++)f.render();
    assert.ok(f.wire.some(m=>m.type==='played'&&m.turnId===5));
    assert.ok(!f.wire.some(m=>m.type==='played'&&m.turnId===3));
    assert.ok(!f.wire.some(m=>m.type==='played'&&m.turnId===old));
    if(rate===48000){
      f.event('speaking',6);
      f.ws.audio(6,new ArrayBuffer((24000*30+1)*2)); // intentional fixture overflow
      assert.ok(f.wire.some(m=>m.type==='stop'));assert.equal(f.track().queue.length,0);
    }else f.element('hangup').handlers.get('click')();
    assert.equal(f.shape(),'rest');
    assert.equal(f.track().valid,false);
  }
});

test('no estimate before actual playback; bounded fallback, packet split, timed replay clock and retired generations',()=>{
  const context=vm.createContext({ArrayBuffer,DataView,Float32Array,Float64Array,setTimeout,clearTimeout});
  vm.runInContext(sources.viseme,context);const {LiveTrack}=context.WhaleViseme;
  const jobs=new Map();let next=0;
  const track=new LiveTrack(fn=>{jobs.set(++next,fn);return next;},id=>jobs.delete(id));
  const pcm=sampleBuffer(Int16Array.from({length:2400},(_,i)=>Math.round(5000*Math.sin(i*.1))));
  track.enqueue(4,pcm);
  const ctx={state:'running',sampleRate:48000,currentTime:1,getOutputTimestamp:()=>({contextTime:1})};
  assert.equal(track.pose(ctx).kind,'idle'); // packet arrival alone cannot animate
  track.clock({type:'playhead',turnId:4,fromFrame:47900,toFrame:48100,fromSample:0,toSample:100});
  assert.equal(track.pose(ctx).kind,'fallback'); // CPU lag, no fake phonemes
  for(const [key,fn] of [...jobs]){jobs.delete(key);fn();}
  assert.ok(track.cues.length>0);assert.ok(['estimated','fallback'].includes(track.pose(ctx).kind));
  track.finish(4);
  const oldSpans=track.spans.length;
  track.clock({type:'playhead',turnId:4,fromFrame:48100,toFrame:48200,fromSample:100,toSample:150});
  assert.equal(track.spans.length,oldSpans);
  track.clear(5);
  track.enqueue(4,pcm);track.clock({type:'playhead',turnId:4,fromFrame:47900,toFrame:48100,fromSample:0,toSample:100});
  assert.equal(track.pose(ctx).kind,'idle');assert.equal(track.cues.length,0);
  track.enqueue(6,pcm);const delayed=[...jobs.values()][0];track.clear(7);
  track.enqueue(8,pcm);delayed();assert.equal(track.turn,8);assert.equal(track.cues.length,0);
  track.clear(9);
  track.enqueue(9,new ArrayBuffer(24000*5*2+2));assert.equal(track.failed,true);
  assert.equal(track.queue.length,0);
  track.clear(10);assert.equal(jobs.size,0);
});

test('internal silence, face toggle and background/resume use output clock rather than packet time',async()=>{
  const f=runtime(48000);await f.start();f.event('speaking',1);
  const samples=Int16Array.from({length:9600},(_,i)=>i>=2400&&i<4800?0:Math.round(4800*Math.sin(i*.123)));
  f.ws.audio(1,sampleBuffer(samples));f.runJobs();f.event('listening',1);
  f.blink();
  for(let i=0;i<24;i++)f.render();
  assert.ok(f.stats().faceMoves>0);
  assert.equal(f.element('blink').getAttribute('visibility'),'visible');
  f.sandbox.whaleFace.setEnabled(false);
  assert.equal(f.element('blink').getAttribute('visibility'),'hidden');
  assert.equal(f.shape(),'rest');for(let i=0;i<12;i++)f.render();assert.equal(f.shape(),'rest');
  f.sandbox.whaleFace.setEnabled(true);
  // Pause is part of the PCM, not network starvation; the clock advances
  // but after the acoustic window settles the estimated pose is closed.
  for(let i=0;i<18;i++)f.render();
  assert.equal(f.track().pose(f.play().context).id,0);assert.ok(f.play().processor.running);
  f.hide(true);assert.equal(f.shape(),'rest');for(let i=0;i<34;i++)f.render();
  assert.equal(f.shape(),'rest');
  f.hide(false);for(let i=0;i<12;i++)f.render();
  assert.notEqual(f.shape(),'rest');
  f.play().context.state='suspended';f.repaint();assert.equal(f.shape(),'rest');
  assert.equal(f.track().pose(f.play().context).kind,'idle');
  f.play().context.state='running';for(let i=0;i<8;i++)f.render();
  assert.notEqual(f.shape(),'rest');
  f.element('hangup').handlers.get('click')();assert.equal(f.shape(),'rest');
});

test('numeric playout clocks do not change PCM, first-audio or drain timing',t=>{
  const source=Int16Array.from({length:24000},(_,i)=>Math.round(5000*Math.sin(i*.101)+1400*Math.sin(i*.29)));
  const render=(rate,clock)=>{
    const ctors=new Map(),sandbox=vm.createContext({sampleRate:rate,Float32Array,ArrayBuffer,DataView,
      AudioWorkletProcessor:class{constructor(){this.messages=[];this.port={postMessage:m=>this.messages.push(m)};}},
      registerProcessor:(name,ctor)=>ctors.set(name,ctor)});
    vm.runInContext(sources.worklet,sandbox);
    const p=new (ctors.get('whale-playback'))();
    if(!clock){p.clockSpan=()=>{};p.pauseClock=()=>{};}
    p.port.onmessage({data:{type:'audio',turnId:1,pcm:sampleBuffer(source)}});
    p.port.onmessage({data:{type:'flush',turnId:1}});
    const samples=[];let first=null,drained=null;
    const start=performance.now();
    for(let frame=0;frame<rate+256;frame+=128){
      const output=new Float32Array(128);p.process([],[[output]]);samples.push(...output);
      if(first===null&&p.messages.some(m=>m.type==='first_audio'))first=frame;
      if(drained===null&&p.messages.some(m=>m.type==='drained'))drained=frame;
    }
    const elapsed=performance.now()-start,spans=p.messages.filter(m=>m.type==='playhead');
    if(clock){
      assert.equal(spans[0].fromSample,0);assert.equal(spans.at(-1).toSample,source.length);
      for(let i=1;i<spans.length;i++){
        assert.equal(spans[i-1].toFrame,spans[i].fromFrame);
        assert.ok(Math.abs(spans[i-1].toSample-spans[i].fromSample)<1e-6);
      }
    }
    return {samples,first,drained,ms:elapsed,messages:p.messages.filter(m=>m.type.startsWith('playhead')).length};
  };
  for(const rate of [44100,48000]){
    render(rate,false);render(rate,true); // warm both paths
    const a=render(rate,false),b=render(rate,true);
    assert.equal(a.first,b.first);assert.equal(a.drained,b.drained);
    assert.deepEqual(a.samples,b.samples);assert.ok(b.messages>30);
    // This isolates timing publication, not the entire historical worklet
    // diff. Wall-clock VM/OS scheduling variance is intentionally ungated.
    t.diagnostic(JSON.stringify({rate,clockPublicationMs:round(b.ms-a.ms),clockMessages:b.messages,
      addedFirstAudioFrames:0,addedDrainFrames:0}));
  }
});

test('local annotated replay follows exact supplied timing, independent of live estimation',()=>{
  const elements=new Map(),frames=new Map();let next=0,time=0;
  const element=name=>{
    if(!elements.has(name)){const a=new Map([['d','rest']]);elements.set(name,
      {getAttribute:k=>a.get(k),setAttribute:(k,v)=>a.set(k,v),addEventListener(){}});}
    return elements.get(name);
  };
  const window={};
  vm.runInNewContext(sources.face,{window,document:{getElementById:element,hidden:false,addEventListener(){}},
    matchMedia:()=>({matches:false}),setTimeout:()=>0,clearTimeout(){},performance:{now:()=>time},
    requestAnimationFrame:fn=>{frames.set(++next,fn);return next;},cancelAnimationFrame:k=>frames.delete(k)});
  const ctx={state:'running',currentTime:30,getOutputTimestamp:()=>({contextTime:time/1000})};
  const tick=ms=>{time=ms;const pending=[...frames.values()];frames.clear();pending.forEach(fn=>fn(ms));return element('lips').getAttribute('d');};
  window.whaleFace.start({context:ctx},{startTime:1,cues:[[0,2],[200,6],[400,7],[600,21]]});
  assert.equal(tick(800),'rest');const poses=[tick(1100),tick(1300),tick(1500)];
  assert.equal(new Set(poses).size,3);assert.ok(!poses.includes('rest'));
  assert.equal(element('motion').getAttribute('data-mouth-source'),'timed');
  assert.equal(tick(1740),'rest');window.whaleFace.stop();assert.equal(frames.size,0);
});

test('independent synthesized Mandarin: streamed PCM inference measured against local oracle (oracle never fed to estimator)',
  {skip:hasFixture?false:'optional read-only synthetic fixture unavailable'},async t=>{
  const {samples,trim}=fixturePCM(await readFile(wavURL));
  // No SAPI timing or transcript is read until the live stream has finished.
  // Actual packet delivery uses only the same PCM framing as DirectServer.
  const f=runtime(48000);await f.start();f.event('speaking',1);
  const observed=[];let sent=0,frames=0,packet=0,first=null;
  const sizes=[311,701,480,963,225,541,379]; // deliberately odd sample counts
  while(sent<samples.length||f.play().processor.size){
    if(sent<samples.length&&f.play().processor.size<1900){
      const end=Math.min(samples.length,sent+sizes[packet++%sizes.length]);
      f.ws.audio(1,sampleBuffer(samples,sent,end));sent=end;f.runJobs();
      if(sent===samples.length)f.event('listening',1);
    }
    const output=f.render(128);frames+=output.length;
    if(first===null&&output.some(x=>x!==0))first=frames-output.length;
    const track=f.track(),clock=f.play().context.getOutputTimestamp().contextTime*48000;
    const span=track.spans.findLast(s=>clock>=s.fromFrame&&clock<s.toFrame);
    if(span&&frames%384===0){
      const at=span.fromSample+(span.toSample-span.fromSample)*(clock-span.fromFrame)/(span.toFrame-span.fromFrame);
      const cue=track.pose(f.play().context);observed.push({at:at/24+trim/24,id:cue.id,kind:cue.kind});
    }
    assert.ok(frames<48000*20);
  }
  assert.ok(first!==null&&f.stats().faceMoves>0);
  assert.ok(f.wire.some(m=>m.type==='played'&&m.turnId===1));
  const lines=(await readFile(oracleURL,'utf8')).split(/\r?\n/);
  const oracle=lines.filter(line=>/^V\s/.test(line)).map(line=>line.trim().split(/\s+/).slice(1).map(Number));
  assert.ok(oracle.length>30&&oracle.every(x=>x.length===3&&x.every(Number.isFinite)));
  const truthAt=at=>oracle.findLast(([start,,length])=>start<=at&&at<start+length);
  let total=0,hit=0,nonSilence=0,nonSilenceHit=0,estimated=0,fallbacks=0;const confusion={};
  const sequence=[];
  for(const row of observed){
    const truth=truthAt(row.at);if(!truth)continue;
    const actual=family(truth[1]),predicted=family(row.id);total++;if(actual===predicted)hit++;
    (confusion[actual]??={})[predicted]=(confusion[actual][predicted]??0)+1;
    if(actual!=='closed'){nonSilence++;if(actual===predicted)nonSilenceHit++;}
    if(row.kind==='estimated')estimated++;if(row.kind==='fallback')fallbacks++;
    sequence.push({at:row.at,actual,predicted});
  }
  const transitions=(list,key)=>list.filter((row,i)=>i&&row[key]!==list[i-1][key]);
  const real=transitions(sequence,'actual'),guessed=transitions(sequence,'predicted'),offsets=[],signed=[],used=new Set();
  for(const edge of real){
    const match=guessed.filter(x=>!used.has(x)&&x.predicted===edge.actual&&Math.abs(x.at-edge.at)<=120)
      .sort((a,b)=>Math.abs(a.at-edge.at)-Math.abs(b.at-edge.at))[0];
    if(match){used.add(match);signed.push(match.at-edge.at);offsets.push(Math.abs(match.at-edge.at));}
  }
  offsets.sort((a,b)=>a-b);signed.sort((a,b)=>a-b);
  const s=f.stats(),durationMs=samples.length/24,metrics={
    durationMs:round(durationMs),trimmedMs:round(trim/24),framesCompared:total,
    coarseHits:hit,coarseHitPct:round(100*hit/total),nonSilenceFrames:nonSilence,
    nonSilenceHits:nonSilenceHit,nonSilenceHitPct:round(100*nonSilenceHit/nonSilence),
    estimatedFrames:estimated,fallbackFrames:fallbacks,matchedTransitions:offsets.length,oracleTransitions:real.length,
    medianMatchedOffsetMs:offsets.length?round(offsets[Math.floor(offsets.length/2)]):null,
    medianSignedOffsetMs:signed.length?round(signed[Math.floor(signed.length/2)]):null,
    p90MatchedOffsetMs:offsets.length?round(offsets[Math.floor(.9*(offsets.length-1))]):null,
    estimatorComputeMs:round(s.inferenceMs),estimatorMsPerAudioSecond:round(s.inferenceMs/(durationMs/1000)),
    workletRenderMs:round(s.workletMs),clockMessages:s.clockMessages,confusion,
  };
  t.diagnostic(JSON.stringify(metrics)); // numeric aggregates only, no transcript or samples
  assert.ok(total>200&&estimated>30&&Number.isFinite(metrics.coarseHitPct));
  assert.ok(s.inferenceMs<durationMs); // must not spend more than real-time on this machine
  f.element('hangup').handlers.get('click')();
});
