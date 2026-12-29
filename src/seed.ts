/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import WebSocket from 'ws';
import { record } from './bridge.ts';
import { cadence, defaults, delivery, speakerId, type Delivery } from './delivery.ts';

const endpoint='wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
export type TtsModel='doubao-seed-tts-3.0';
export type CustomVoice={id:string;label:string;ttsModel?:TtsModel};
export type WebSearchType='web_custom_api'|'web_global_api';
export type WebSearchConfig={enabled:boolean;type:WebSearchType};
export type SeedTool={type:'function';name:string;description:string;parameters:Record<string,unknown>};
export type SeedFeatures={tools?:readonly SeedTool[];strictAudit?:boolean;enableMusic?:boolean;webSearch?:{type:WebSearchType;apiKey:string}};
export type SeedOptions = { voice:string; open:()=>WebSocket; delivery?:Delivery; ttsModel?:TtsModel } & SeedFeatures;

export function validKey(value:unknown):value is string {
  return typeof value==='string'&&/^[\x21-\x7e]{16,512}$/.test(value);
}
export function supportsMusic(voice:string,tone:Delivery['tone']='configured',ttsModel?:TtsModel):boolean{
  return tone!=='configured'||(ttsModel!=='doubao-seed-tts-3.0'&&!/^S_/.test(voice));
}
const badVoiceLabel=/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const sensitiveVoiceLabel=/(?:\d[\s-]*){5}|https?:|www\.|@|(?:api[_ -]?key|bearer|password|secret|token)\b|(?:密码|口令|验证码|密钥|私钥|身份证|银行卡)|[a-z0-9_-]{24,}|[<>]/iu;
export function parseCustomVoices(raw:unknown):CustomVoice[]{
  if(!Array.isArray(raw)||raw.length>32)throw Error('自定义音色库无效');
  const voices:CustomVoice[]=[],ids=new Set<string>();
  for(const item of raw){
    if(!item||typeof item!=='object'||Array.isArray(item)||
       (Object.getPrototypeOf(item)!==Object.prototype&&Object.getPrototypeOf(item)!==null)||
       Object.keys(item).some(k=>!['id','label','ttsModel'].includes(k))||
       !Object.hasOwn(item,'id')||!Object.hasOwn(item,'label'))throw Error('自定义音色库无效');
    const {id,label}=item;
    const ttsModel=Object.hasOwn(item,'ttsModel')?item.ttsModel:undefined;
    if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,96}$/.test(id)||ids.has(id)||
       typeof label!=='string'||badVoiceLabel.test(label)||
       (ttsModel!==undefined&&ttsModel!=='doubao-seed-tts-3.0'))throw Error('自定义音色库无效');
    const name=label.trim();
    if(!name||[...name].length>40||sensitiveVoiceLabel.test(name))throw Error('自定义音色库无效');
    ids.add(id);voices.push({id,label:name,...(ttsModel?{ttsModel}:{})});
  }
  return voices;
}
export function webSearchConfig(raw:unknown):WebSearchConfig{
  const value=record(raw),{enabled,type='web_custom_api'}=value;
  if((Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)||
     Object.keys(value).some(k=>k!=='enabled'&&k!=='type')||
     typeof enabled!=='boolean'||(type!=='web_custom_api'&&type!=='web_global_api'))throw Error('语音设置无效');
  return {enabled,type};
}
export function seedOptions(raw:unknown, key:string,webSearchKey?:string): SeedOptions {
  const config=record(raw);
  const {enabled, provider, voice='zh_female_vv_jupiter_bigtts', ttsModel,enableMusic,strictAudit}=config;
  if (enabled!==true || provider!=='seeduplex' || typeof voice!=='string' ||
      !/^[a-zA-Z0-9_-]{1,96}$/.test(voice) || !validKey(key) ||
      (ttsModel!==undefined && ttsModel!=='doubao-seed-tts-3.0') ||
      (strictAudit!==undefined&&typeof strictAudit!=='boolean')||
      (enableMusic!==undefined&&typeof enableMusic!=='boolean')||
      Object.keys(config).some(k=>!['enabled','provider','voice','delivery','ttsModel','enableMusic','strictAudit','webSearch','customVoices'].includes(k))) throw Error('语音设置无效');
  if(config.customVoices!==undefined)parseCustomVoices(config.customVoices);
  const search=config.webSearch===undefined?undefined:webSearchConfig(config.webSearch);
  if(search?.enabled&&(!validKey(webSearchKey)||webSearchKey===key))throw Error('语音设置无效');
  return {voice, ...(strictAudit!==undefined?{strictAudit}:{}),...(ttsModel?{ttsModel}:{}),...(enableMusic!==undefined?{enableMusic}:{}),
    ...(search?.enabled&&validKey(webSearchKey)?{webSearch:{type:search.type,apiKey:webSearchKey}}:{}),
    delivery:config.delivery===undefined ? defaults : delivery(config.delivery), open:()=>new WebSocket(endpoint,{
    headers:{'X-Api-Key':key}, agent:false, followRedirects:false, handshakeTimeout:6000,
    perMessageDeflate:false, maxPayload:384*1024,
  })};
}

export function createSession(voice:string,instructions?:string,settings:Delivery=defaults,ttsModel?:TtsModel,features?:SeedFeatures) {
  const {tone,speed,loudness,normalize}=settings;
  const base=instructions ?? '你是正在进行一对一语音通话的 AI 助手。用自然、简短的中文交流。不要编造共同经历。';
  const ttsExtra:{max_length_to_filter_parenthesis:number;model_id?:TtsModel}={max_length_to_filter_parenthesis:60};
  if (ttsModel==='doubao-seed-tts-3.0' && tone==='configured') ttsExtra.model_id=ttsModel;
  const dialogExtra={enable_music:Boolean(features?.enableMusic&&supportsMusic(voice,tone,ttsModel)),
    enable_loudness_norm:normalize,
    ...(features?.strictAudit!==undefined?{strict_audit:features.strictAudit}:{}),
    ...(features?.webSearch?{enable_volc_websearch:true,volc_websearch_type:features.webSearch.type,
      volc_websearch_api_key:features.webSearch.apiKey}:{})};
  return {
    type:'session.create',
    session:{
      model:'1.2.6.1',
      ...(features?.tools?.length?{tools:features.tools}:{}),
      instructions:cadence+'\n'+base,
      audio:{
        input:{format:{type:'pcm',rate:16000}},
        output:{format:{type:'pcm_s16le',rate:24000},voice:speakerId(voice,tone),speed,loudness},
      },
    },
    extension:{asr:{},tts:{extra:ttsExtra},
      dialog:{extra:dialogExtra}},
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
