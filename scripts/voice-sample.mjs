/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {setTimeout as wait} from 'node:timers/promises';
import {Realtime} from '../src/realtime.ts';
import {decodeAudio,eventFailed} from '../src/seed.ts';
import {bytes,frameMs,rmsDb} from '../src/pcm.ts';
import {speechTestFrames} from './cable-check.mjs';

const events=['session.created','input_audio_buffer.committed','conversation.item.input_audio_transcription.started',
  'conversation.item.input_audio_transcription.delta','conversation.item.input_audio_transcription.completed',
  'response.output_text.delta','response.output_text.done','response.output_audio.started',
  'response.output_audio.delta','response.output_audio.done','response.done','response.canceled','error'];
function kind(value){
  if(value==null)return '-';
  if(typeof value==='string')return value.length===0?'empty':value.length>256?'long':'str';
  return typeof value;
}

// A closed vocabulary only. Never print event bodies, identifiers or unknown names.
function describe(evt,binary){
  if(binary)return 'binary';
  if(evt===undefined)return 'invalid-json';
  if(!events.includes(evt?.type))return 'other';
  let shape=evt.type;
  if(evt.type.startsWith('response.output_audio.')){
    shape+=' q='+kind(evt.question_id)+' r='+kind(evt.response_id)+' i='+kind(evt.item_id);
    if(evt.type==='response.output_audio.delta'){
      let format;
      try{format=decodeAudio(evt.delta).length%2?'odd':'pcm'}
      catch{format=kind(evt.delta)==='str'||kind(evt.delta)==='long'?'invalid-base64':kind(evt.delta)}
      shape+=' data='+format;
    }
  }else if(evt.type.startsWith('conversation.'))shape+=' i='+kind(evt.item_id);
  return shape+(eventFailed(evt)?' err':'');
}

const elapsed=(from,to)=>from===undefined || to===undefined ? null :
  Math.max(-120000,Math.min(120000,Math.round(to-from)));

// Exercise the same upload clock and reply decoder without QQ or playback.
export async function checkSample(model,signal,options={}){
  const {commitAfterMs}=options;
  if(commitAfterMs!==undefined && (!Number.isInteger(commitAfterMs) || commitAfterMs<0 || commitAfterMs>2000))
    throw Error('主动判停等待时长无效');
  if(signal.aborted)return {reason:'user'};
  const frames=options.frames??await speechTestFrames('test');
  if(signal.aborted)return {reason:'user'};
  if(!Array.isArray(frames) || !frames.length || frames.some(f=>!Buffer.isBuffer(f) || f.length!==bytes))
    throw Error('测试语音帧无效');
  const commitMode=commitAfterMs!==undefined;
  // Retain the full phrase through its last audible frame. The comparison
  // adds exactly the requested number of zero frames, not TTS trailing time.
  let speechFrames=frames.length;
  for(let i=frames.length-1;i>=0;i--) if(rmsDb(frames[i])>=-48){speechFrames=i+1;break;}
  const commitAfterFrames=commitMode?speechFrames+Math.ceil(commitAfterMs/frameMs):0;
  const silence=Buffer.alloc(bytes);
  let count=0,last='',decoded=0;
  let speechEndAt,commitAt,committedAt,asrDoneAt,packetAt;
  let commitSent=false,attempted=false,responseCount=0,observing=true;
  const shapes=new Set();
  const voice=new Realtime({...model,open(){
    const ws=model.open();
    ws.on('message',(data,binary)=>{
      let evt;
      if(!binary)try{evt=JSON.parse(data.toString())}catch{}
      last=describe(evt,binary);
      if(shapes.size<24)shapes.add(last);
      if(!observing || !evt || typeof evt!=='object')return;
      const now=performance.now();
      if(evt.type==='input_audio_buffer.committed' && !eventFailed(evt))committedAt??=now;
      if(evt.type==='conversation.item.input_audio_transcription.completed')asrDoneAt??=now;
      if(evt.type==='response.output_audio.started')responseCount++;
      if(evt.type==='response.output_audio.delta')packetAt??=now;
    });
    return ws;
  }},{write(){decoded++;return true},clear:()=>true,pending:()=>0});
  const stop=()=>{observing=false;voice.stop();};
  signal.addEventListener('abort',stop,{once:true});
  try{
    const until=performance.now()+15000;
    voice.start();
    while(voice.status().phase==='connecting')await wait(10);
    let due=performance.now();
    while(voice.status().active && performance.now()<until &&
          (decoded<5 || (commitMode && (!attempted || (speechEndAt!==undefined && performance.now()<speechEndAt+1500))))){
      const index=count++;
      const frame=commitMode && index>=speechFrames?silence:frames[index]??silence;
      voice.capture(frame,undefined,index===speechFrames-1?at=>{speechEndAt=at;}:undefined);
      if(commitMode && count===commitAfterFrames){
        attempted=true;
        commitAt=performance.now();
        commitSent=voice.commitInput();
        if(!commitSent)commitAt=undefined;
      }
      due=Math.max(performance.now()+10,due+frameMs);
      await wait(Math.max(1,Math.round(due-performance.now())));
    }
    const {issue,connectMs,uploaded,firstPacketMs,dropped}=voice.status();
    stop();
    const closed=await voice.whenClosed();
    const reason=signal.aborted?'user':issue??(!closed?'unconfirmed':decoded?'decoded':'timeout');
    return {reason,connectMs,uploaded,dropped,firstPacketMs,decoded,closed,shapes:[...shapes],last,
      speechFrames,speechEndToAsrMs:elapsed(speechEndAt,asrDoneAt),speechEndToPacketMs:elapsed(speechEndAt,packetAt),
      commitSent,committed:committedAt!==undefined,commitToCommittedMs:elapsed(commitAt,committedAt),
      commitToAsrMs:elapsed(commitAt,asrDoneAt),commitToPacketMs:elapsed(commitAt,packetAt),responseCount};
  }finally{
    signal.removeEventListener('abort',stop);
    stop();
  }
}
