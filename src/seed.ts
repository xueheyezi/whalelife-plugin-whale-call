/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import WebSocket from 'ws';
import { record } from './bridge.ts';
import { cadence, defaults, delivery, speakerId, type Delivery } from './delivery.ts';

const endpoint='wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
export type TtsModel='doubao-seed-tts-3.0';
export type SeedOptions = { voice:string; open:()=>WebSocket; delivery?:Delivery; ttsModel?:TtsModel };

export function seedOptions(raw:unknown, key:string): SeedOptions {
  const config=record(raw);
  const {enabled, provider, voice='zh_female_vv_jupiter_bigtts', ttsModel}=config;
  if (enabled!==true || provider!=='seeduplex' || typeof voice!=='string' ||
      !/^[a-zA-Z0-9_-]{1,96}$/.test(voice) || !/^[\x21-\x7e]{16,512}$/.test(key) ||
      (ttsModel!==undefined && ttsModel!=='doubao-seed-tts-3.0') ||
      Object.keys(config).some(k=>!['enabled','provider','voice','delivery','ttsModel'].includes(k))) throw Error('语音设置无效');
  return {voice, ...(ttsModel?{ttsModel}:{}), delivery:config.delivery===undefined ? defaults : delivery(config.delivery), open:()=>new WebSocket(endpoint,{
    headers:{'X-Api-Key':key}, agent:false, followRedirects:false, handshakeTimeout:6000,
    perMessageDeflate:false, maxPayload:384*1024,
  })};
}

export function createSession(voice:string,instructions?:string,settings:Delivery=defaults,ttsModel?:TtsModel) {
  const {tone,speed,loudness,normalize}=settings;
  const base=instructions ?? '你是正在进行一对一语音通话的 AI 助手。用自然、简短的中文交流。不要编造共同经历。';
  const ttsExtra:{max_length_to_filter_parenthesis:number;model_id?:TtsModel}={max_length_to_filter_parenthesis:60};
  if (ttsModel==='doubao-seed-tts-3.0' && tone==='configured') ttsExtra.model_id=ttsModel;
  return {
    type:'session.create',
    session:{
      model:'1.2.6.1',
      instructions:cadence+'\n'+base,
      audio:{
        input:{format:{type:'pcm',rate:16000}},
        output:{format:{type:'pcm_s16le',rate:24000},voice:speakerId(voice,tone),speed,loudness},
      },
    },
    extension:{asr:{},tts:{extra:ttsExtra},
      dialog:{extra:{enable_music:false,enable_loudness_norm:normalize}}},
  };
}

export function decodeAudio(data: unknown) {
  if (typeof data!=='string' || !data.length || data.length>256*1024 || data.length%4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw Error('模型音频格式无效');
  return Buffer.from(data,'base64');
}

export function handshakeIssue(code:number|undefined) {
  switch(code) {
    case 400: return 'request';
    case 401: return 'auth';
    case 403: return 'permission';
    case 429: return 'rate';
    default: return code && code>=500 && code<600 ? 'server' : 'network';
  }
}

export function eventFailed(event:Record<string,unknown>) {
  return Boolean(event.error) || (event.status_code!==undefined && event.status_code!==0);
}

// A single error code can cover several causes. Never expose provider text.
export function serviceIssue(message:Record<string,unknown>) {
  const nested=message.error && typeof message.error==='object'?message.error as Record<string,unknown>:{};
  for(const field of [nested.message,nested.code,message.message,message.error]) {
    if(typeof field!=='string')continue;
    if(/\bInvalidSpeaker\b/.test(field))return 'speaker';
    if(/\bExceededConcurrentDurationLimit\b/.test(field))return 'rate';
  }
  return 'service';
}

// Leave a short window for session.closed and late usage. Detach the audio consumer first.
export function disconnect(socket:WebSocket):Promise<boolean> {
  socket.removeAllListeners('message');
  if (socket.readyState!==WebSocket.OPEN) {
    if (socket.readyState!==WebSocket.CLOSED) socket.terminate();
    return Promise.resolve(false);
  }
  return new Promise(resolve=>{
    let acknowledged=false;
    const timeout=setTimeout(()=>{resolve(acknowledged);socket.terminate()},2500);
    timeout.unref();
    socket.once('close',()=>{
      clearTimeout(timeout);
      resolve(acknowledged);
    });
    socket.on('message',(data,binary)=>{
      try {
        const event=JSON.parse(data.toString());
        if (!binary && event?.type==='session.closed') {
          acknowledged=!eventFailed(event);
          socket.close();
        }
      } catch { socket.terminate(); }
    });
    try { socket.send(JSON.stringify({type:'session.close',event_id:'event_close'})); }
    catch { socket.terminate(); }
  });
}
