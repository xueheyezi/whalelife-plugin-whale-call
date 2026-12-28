/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {checkCables,exercise,speechTestFrames} from './cable-check.mjs';
import {rmsDb} from '../src/pcm.ts';
import {defaults} from '../src/delivery.ts';
import {confirmCloud,oneCall,readPreset} from './manual-seed.mjs';

const asr='conversation.item.input_audio_transcription.';
const tts='response.output_audio.';

// In-process transport for the production Realtime client. It detects sound
// levels only. Replies are fixed local PCM, never a recording of the caller.
class Drill extends EventEmitter {
  readyState=0;
  bufferedAmount=0;
  hot=0;
  quiet=0;
  talking=false;
  question=0;
  reply=null;
  replied=0;

  constructor(clips) {
    super();
    this.clips=clips;
    queueMicrotask(()=>{
      if(this.readyState!==0)return;
      this.readyState=1;
      this.emit('open');
    });
  }

  packet(type,fields={}) {
    queueMicrotask(()=>{
      if(this.readyState===1)this.emit('message',JSON.stringify({type,...fields}),false);
    });
  }

  send(json) {
    const msg=JSON.parse(json);
    if(msg.type==='session.create') return this.packet('session.created');
    if(msg.type==='session.close') return this.packet('session.closed');
    if(msg.type==='response.cancel') {
      const ids=this.reply?.ids;
      this.reply=null;
      return this.packet('response.canceled',{...ids,event_id:'cancel'+msg.event_id});
    }
    if(msg.type!=='input_audio_buffer.append')throw Error('未知演练事件');
    const pcm=Buffer.from(msg.audio,'base64');
    if(pcm.length!==640)throw Error('演练帧长错误');
    const active=rmsDb(pcm)>=(this.talking?-47:-39);
    this.hot=active?this.hot+1:0;
    this.quiet=active?0:this.quiet+1;
    if(!this.talking && this.hot>=5) {
      this.talking=true;
      const item_id='q'+(++this.question);
      this.packet(asr+'started',{item_id});
      this.packet(asr+'delta',{item_id,delta:'演练'});
    }
    if(this.talking && this.quiet>=14) {
      this.talking=false;
      const item_id='q'+this.question;
      this.packet(asr+'completed',{item_id});
      const ids={question_id:item_id,response_id:'r'+this.question};
      const pcm=this.clips[this.replied++%this.clips.length];
      this.reply={ids,pcm,offset:0};
      this.packet(tts+'started',ids);
    }
    // A short head start, then 20 ms per incoming frame. Exercise real
    // response.cancel handling while the first reply is still in flight.
    if(this.reply) {
      const {ids,pcm,offset}=this.reply;
      const chunk=pcm.subarray(offset,offset+(offset===0?3840:960));
      this.packet(tts+'delta',{...ids,delta:chunk.toString('base64')});
      this.reply.offset+=chunk.length;
      if(this.reply.offset===pcm.length) {
        this.packet(tts+'done',ids);
        this.reply=null;
      }
    }
  }

  close() {
    if(this.readyState===3)return;
    this.readyState=3;
    this.reply=null;
    this.emit('close');
  }

  terminate(){this.close()}
}

export function rehearsal(clips) {
  if(!Array.isArray(clips) || clips.length!==2 ||
    clips.some(clip=>!Buffer.isBuffer(clip) || clip.length%2 || clip.length<960 || clip.length>480000))
    throw Error('需要两段本机演练语音');
  return {voice:'offline',delivery:{...defaults,interruption:'balanced'},open:()=>new Drill(clips)};
}

export function watchRoutes(stream,controller,{startup=7000,expiry=1200}={}) {
  const {signal}=controller;
  return new Promise((resolve,reject)=>{
    if(signal.aborted)return reject(signal.reason);
    const lines=createInterface({input:stream,crlfDelay:Infinity});
    const fail=()=>controller.abort('route');
    const expire=()=>controller.abort('monitor');
    let timer=setTimeout(expire,startup);
    signal.addEventListener('abort',()=>{
      clearTimeout(timer);
      lines.close();
      reject(Error('QQ 线路检查已停止'));
    },{once:true});
    lines.once('close',fail);
    lines.once('error',fail);
    lines.on('line',line=>{
      if(signal.aborted)return;
      try {
        const state=JSON.parse(line);
        if(!state || Object.keys(state).length!==5 || state.speaker!=='ready' || state.mic!=='ready' || state.stable!==true ||
           state.otherCapture!==false || state.otherPlayback!==false)return fail();
        clearTimeout(timer);
        timer=setTimeout(expire,expiry);
        resolve();
      } catch {fail()}
    });
  });
}

export async function monitorQQ(controller) {
  controller.signal.throwIfAborted();
  const path=fileURLToPath(new URL('./qq-routes.ps1',import.meta.url));
  const monitor=spawn('pwsh.exe',['-NoProfile','-NonInteractive','-File',path,'-Watch'],
    {windowsHide:true,stdio:['ignore','pipe','ignore']});
  const stop=()=>controller.abort('monitor');
  monitor.once('error',stop);
  monitor.once('exit',stop);
  controller.signal.addEventListener('abort',()=>monitor.kill(),{once:true});
  await watchRoutes(monitor.stdout,controller);
}

function snapshot(media) {
  const {received,sent,played,gaps,clearAckMs,playbackP95Ms,pendingMs,voice}=media.status();
  return {received,sent,played,gaps,clearAckMs,playbackP95Ms,pendingMs,phase:voice?.phase,
    replyPlayedMs:voice?.replyPlayedMs,lastCut:voice?.lastCut,
    localDuckMs:voice?.localDuckMs,localAsrMs:voice?.localAsrMs,
    asrPacketMs:voice?.asrPacketMs,packetPlayedMs:voice?.packetPlayedMs,
    packetVoicedMs:voice?.packetVoicedMs,nearVoicedMs:voice?.nearVoicedMs,
    nearAsrMs:voice?.nearAsrMs,localDiag:voice?.localDiag,nearDiag:voice?.nearDiag,
    acknowledgments:voice?.acknowledgments,evaluating:voice?.evaluating,
    interruptions:voice?.interruptions,connectMs:voice?.connectMs,firstPacketMs:voice?.firstPacketMs,
    dropped:voice?.dropped,uploaded:voice?.uploaded,bufferedMs:voice?.bufferedMs,
    peakBufferedMs:voice?.peakBufferedMs,pressure:voice?.pressure};
}

export async function runConversation(media,parent,report,prepared,seconds=60) {
  parent.throwIfAborted();
  if(!Number.isInteger(seconds) || seconds<1 || seconds>60)throw Error('时长不合法');
  const start=performance.now();
  const signal=AbortSignal.any([parent,AbortSignal.timeout(seconds*1000)]);
  if(!media.startVoice(prepared))throw Error('语音会话未就绪');
  let summary=snapshot(media);
  const stop=()=>{summary=snapshot(media);media.stopVoice()};
  signal.addEventListener('abort',stop,{once:true});
  try {
    while(!signal.aborted){
      const state=media.status();
      if(state.phase!=='ready' || !state.voice?.active){
        const reason=state.phase!=='ready'?'media':state.voice?.issue??'network';
        return {...snapshot(media),reason};
      }
      const remaining=Math.ceil(seconds-(performance.now()-start)/1000);
      if(remaining<=0){stop();break}
      report({...snapshot(media),remaining});
      await delay(150,undefined,{signal}).catch(error=>{if(!signal.aborted)throw error});
    }
    return summary;
  } finally {
    signal.removeEventListener('abort',stop);
    media.stopVoice();
  }
}

function safeNearDiag(value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return;
  const safe={};
  const bounded=(n,max)=>Number.isSafeInteger(n) && n>=0 && n<=max;
  for (const k of ['frames','near','tail','quiet','unknown'])
    if (bounded(value[k],Number.MAX_SAFE_INTEGER)) safe[k]=value[k];
  for (const k of ['minDtMs','maxDtMs','afterNearMs'])
    if (value[k]===null || bounded(value[k],120000)) safe[k]=value[k];
  if (bounded(value.maxRms,32768)) safe.maxRms=value.maxRms;
  if (['ok','none','no-near','tail-overflow','short-quiet','too-late','stale-capture','gap',
    'unknown-reset','conflict'].includes(value.reason)) safe.reason=value.reason;
  return Object.keys(safe).length ? safe : undefined;
}

// Never report diagnostics in progress messages or hosted output.
export function reportData({nearDiag,localDiag,...data},hosted) {
  if (hosted || data.phase!=='finished') return data;
  const safe=safeNearDiag(nearDiag);
  return {...data,...(localDiag===undefined?{}:{localDiag}),...(safe?{nearDiag:safe}:{})};
}

async function main(){
  const cloud=process.argv[2]==='--seeduplex';
  const hosted=process.argv.length===5 && process.argv[4]==='--hosted';
  if((process.argv.length!==4 && !hosted) || (!cloud && process.argv[2]!=='--rehearse') ||
     process.argv[3]!=='--confirmed-test-peer' || process.stdin.isTTY)
    throw Error('请通过测试小窗核对设备和测试对象');
  const controller=new AbortController();
  const {signal}=controller;
  const stop=()=>controller.abort('user');
  if(!cloud){
    process.stdin.once('data',stop);
    process.stdin.once('end',stop);
    process.stdin.once('error',stop);
  }
  process.once('SIGINT',stop);
  const report=data=>console.log(JSON.stringify(reportData(data,hosted)));
  try {
    report({phase:'preparing'});
    let call;
    if(cloud && hosted){
      // Already validated by the host, independently checked here before I/O.
      // No fallback to a local persona file, account, endpoint or saved key.
      call=await confirmCloud(process.stdin,controller,5000,'hosted');
    } else if(cloud){
      const preset=await readPreset();
      call=oneCall(preset,await confirmCloud(process.stdin,controller));
    }
    await monitorQQ(controller);
    signal.throwIfAborted();
    const {module,createAudioBackend,routes}=await checkCables();
    signal.throwIfAborted();
    const {createDaemon}=await import(module);
    const model=cloud?call.model:rehearsal(await Promise.all(['first','next'].map(phrase=>speechTestFrames(phrase))));
    signal.throwIfAborted();
    const conversation={model,run:media=>runConversation(media,signal,report,call?.prepared,cloud?30:60)};
    const result=await exercise(createDaemon,createAudioBackend,routes,{manual:true,signal,conversation});
    report({...result,phase:'finished',reason:signal.reason??result.reason??'limit'});
  } catch {
    if(!signal.aborted)throw Error('通话测试未完成');
    report({phase:'finished',reason:signal.reason});
  } finally {
    controller.abort('done');
    process.stdin.destroy();
    process.off('SIGINT',stop);
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main().catch(()=>{
    console.log(JSON.stringify({phase:'failed'}));
    process.exitCode=1;
  });
}
