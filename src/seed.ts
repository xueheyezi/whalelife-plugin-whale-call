/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import WebSocket from 'ws';
import { record } from './bridge.ts';

const endpoint='wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
export type SeedOptions = { voice:string; open:()=>WebSocket };

export function seedOptions(raw:unknown, key:string): SeedOptions {
  const config=record(raw);
  const {enabled, provider, voice='zh_female_vv_jupiter_bigtts'}=config;
  if (enabled!==true || provider!=='seeduplex' || typeof voice!=='string' ||
      !/^[a-zA-Z0-9_-]{1,96}$/.test(voice) || !/^[\x21-\x7e]{16,512}$/.test(key) ||
      Object.keys(config).some(k=>!['enabled','provider','voice'].includes(k))) throw Error('语音设置无效');
  return {voice, open:()=>new WebSocket(endpoint,{
    headers:{'X-Api-Key':key}, agent:false, followRedirects:false, handshakeTimeout:6000,
    perMessageDeflate:false, maxPayload:384*1024,
  })};
}

export function createSession(voice:string,instructions?:string) {
  return {
    type:'session.create',
    session:{
      model:'1.2.6.1',
      instructions:instructions ?? '你是正在进行一对一语音通话的 AI 助手。用自然、简短的中文交流，每次先回应一两句。认真听完，用户插话时停下听。不要编造共同经历。',
      audio:{
        input:{format:{type:'pcm',rate:16000}},
        output:{format:{type:'pcm_s16le',rate:24000}, voice, speed:0, loudness:0},
      },
    },
    extension:{asr:{}, tts:{}, dialog:{extra:{enable_music:false}}},
  };
}

export function decodeAudio(data: unknown) {
  if (typeof data!=='string' || !data.length || data.length>256*1024 || data.length%4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw Error('模型音频格式无效');
  return Buffer.from(data,'base64');
}

// Leave a short window for session.closed and late usage. Detach the audio consumer first.
export function disconnect(socket:WebSocket) {
  socket.removeAllListeners('message');
  if (socket.readyState===WebSocket.CLOSED) return;
  if (socket.readyState!==WebSocket.OPEN) { socket.terminate(); return; }
  const timeout=setTimeout(()=>socket.terminate(),2500);
  timeout.unref();
  socket.once('close',()=>clearTimeout(timeout));
  socket.on('message',data=>{
    try {
      if (JSON.parse(data.toString())?.type==='session.closed') socket.close();
    } catch { socket.terminate(); }
  });
  try { socket.send(JSON.stringify({type:'session.close',event_id:'event_close'})); }
  catch { socket.terminate(); }
}
