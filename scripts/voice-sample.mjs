/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {setTimeout as wait} from 'node:timers/promises';
import {Realtime} from '../src/realtime.ts';
import {decodeAudio} from '../src/seed.ts';
import {bytes,frameMs} from '../src/pcm.ts';
import {speechTestFrames} from './cable-check.mjs';

const events=['session.created','conversation.item.input_audio_transcription.started',
  'conversation.item.input_audio_transcription.delta','conversation.item.input_audio_transcription.completed',
  'response.output_text.delta','response.output_text.done','response.output_audio.started',
  'response.output_audio.delta','response.output_audio.done','response.done','response.canceled','error'];
function kind(value){
  if(value==null)return '-';
  if(typeof value==='string')return value.length===0?'empty':value.length>256?'long':'str';
  return typeof value;
}

// A closed vocabulary only. Never print event bodies, identifiers or unknown names.
function describe(data,binary){
  if(binary)return 'binary';
  let evt;
  try{evt=JSON.parse(data.toString())}catch{return 'invalid-json'}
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
  return shape;
}

// Exercise the same upload clock and reply decoder without QQ or playback.
export async function checkSample(model,signal){
  if(signal.aborted)return {reason:'user'};
  const frames=await speechTestFrames('test');
  if(signal.aborted)return {reason:'user'};
  const silence=Buffer.alloc(bytes);
  let count=0,last='',decoded=0;
  const shapes=new Set();
  const voice=new Realtime({...model,open(){
    const ws=model.open();
    ws.on('message',(data,binary)=>{
      last=describe(data,binary);
      if(shapes.size<24)shapes.add(last);
    });
    return ws;
  }},{write(){decoded++;return true},clear:()=>true,pending:()=>0});
  const stop=()=>voice.stop();
  signal.addEventListener('abort',stop,{once:true});
  try{
    const until=performance.now()+15000;
    voice.start();
    while(voice.status().phase==='connecting')await wait(10);
    let due=performance.now();
    while(voice.status().active && performance.now()<until && decoded<5){
      voice.capture(frames[count++]??silence);
      due=Math.max(performance.now()+10,due+frameMs);
      await wait(Math.max(1,Math.round(due-performance.now())));
    }
    const {issue,connectMs,uploaded,firstPacketMs,dropped}=voice.status();
    stop();
    const closed=await voice.whenClosed();
    const reason=signal.aborted?'user':issue??(!closed?'unconfirmed':decoded?'decoded':'timeout');
    return {reason,connectMs,uploaded,dropped,firstPacketMs,decoded,closed,shapes:[...shapes],last};
  }finally{
    signal.removeEventListener('abort',stop);
    stop();
  }
}
