/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {readFile} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {Realtime} from '../src/realtime.ts';
import {pathToFileURL} from 'node:url';
import {record} from '../src/bridge.ts';
import {seedOptions,webSearchConfig} from '../src/seed.ts';
import {delivery} from '../src/delivery.ts';
import {prepareStyle} from '../src/persona.ts';
import {deskPreset} from '../src/manual.ts';

function voiceOptions(rawVoice) {
  const settings=record(rawVoice);
  if(settings.provider!=='seeduplex' ||
    typeof settings.voice!=='string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(settings.voice) ||
    (settings.ttsModel!==undefined && settings.ttsModel!=='doubao-seed-tts-3.0') ||
    (settings.enableMusic!==undefined&&typeof settings.enableMusic!=='boolean') ||
    Object.keys(settings).some(k=>!['provider','enabled','voice','delivery','ttsModel','enableMusic','webSearch'].includes(k)))
    throw Error('预设不匹配');
  return {provider:'seeduplex',voice:settings.voice,
    ...(settings.ttsModel?{ttsModel:settings.ttsModel}:{}),
    ...(settings.enableMusic!==undefined?{enableMusic:settings.enableMusic}:{}),
    ...(settings.webSearch!==undefined?{webSearch:webSearchConfig(settings.webSearch)}:{}),
    delivery:delivery(settings.delivery)};
}

export function manualPreset(rawVoice,rawPersona) {
  const {matchName,style}=record(rawPersona);
  if(matchName!=='小雪鱼')throw Error('通话人格不匹配');
  return {name:matchName,options:voiceOptions(rawVoice),prepared:prepareStyle(matchName,style)};
}

const read=async file=>JSON.parse(await readFile(new URL('../config/小雪鱼通话/'+file,import.meta.url),'utf8'));

export async function readPreset() {
  return manualPreset(await read('realtime.json'),await read('persona.json'));
}

export function oneCall({options,prepared},key,webSearchKey) {
  if(typeof key!=='string')throw Error('缺少本次密钥');
  return {model:seedOptions({...options,enabled:true},key,webSearchKey),prepared};
}

function hostedCall(raw,key) {
  const {name,style,delivery}=deskPreset(raw);
  return oneCall({options:{provider:'seeduplex',voice:'zh_female_vv_jupiter_bigtts',delivery},
    prepared:prepareStyle(name,style)},key);
}

// The private stdin pipe has a single authorization frame. Any subsequent
// data, a closed panel or a broken pipe revokes the session immediately.
export function confirmCloud(stream,controller,timeout=5000,scope='call') {
  const {signal}=controller;
  return new Promise((resolve,reject)=>{
    const denied=()=>Error('未获得本次通话授权');
    if(signal.aborted)return reject(denied());
    let input=Buffer.alloc(0),accepted=false;
    const stop=()=>controller.abort('user');
    const fail=()=>controller.abort('consent');
    const timer=setTimeout(fail,timeout);
    signal.addEventListener('abort',()=>{
      clearTimeout(timer);
      input.fill(0);
      reject(denied());
    },{once:true});
    stream.once('end',stop);
    stream.once('close',stop);
    stream.once('error',stop);
    stream.on('data',chunk=>{
      if(signal.aborted)return;
      if(accepted)return stop();
      if(input.length+chunk.length>(scope==='hosted'?8192:1024))return fail();
      const previous=input;
      input=Buffer.concat([previous,chunk]);
      previous.fill(0);
      const newline=input.indexOf(10);
      if(newline===-1)return;
      if(newline!==input.length-1)return fail();
      try {
        const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(input));
        const permitted=scope==='probe'
          ? value?.probe===true && Object.keys(value).length===3
          : scope==='sample' ? value?.sample===true && Object.keys(value).length===3
          : scope==='sample-commit' ? value?.sampleCommit===true && Object.keys(value).length===3
          : scope==='hosted' ? value?.scope==='hosted-call' && value.peer===true && value.upload===true &&
            Object.hasOwn(value,'preset') && Object.keys(value).length===6
          : scope==='call' && value?.peer===true && value.upload===true && Object.keys(value).length===4;
        if(!permitted || value.paid!==true || typeof value.key!=='string' ||
           !/^[\x21-\x7e]{16,512}$/.test(value.key))return fail();
        const grant=scope==='hosted'?hostedCall(value.preset,value.key):value.key;
        accepted=true;
        clearTimeout(timer);
        resolve(grant);
      } catch { fail() }
      finally { input.fill(0);input=Buffer.alloc(0); }
    });
  });
}

export async function checkSession(model,signal) {
  if(signal.aborted)return {reason:'user',connectMs:null};
  const session=new Realtime(model,{write:()=>false,clear:()=>true,pending:()=>0});
  const stop=()=>session.stop();
  signal.addEventListener('abort',stop,{once:true});
  try {
    session.start();
    while(session.status().phase==='connecting')await wait(10);
    const {connectMs,issue}=session.status();
    stop();
    const closed=await session.whenClosed();
    const reason=signal.aborted?'user':issue??(closed && connectMs!==null?'verified':'unconfirmed');
    return {reason,connectMs};
  } finally {
    signal.removeEventListener('abort',stop);
    stop();
  }
}

async function probe(scope) {
  const controller=new AbortController();
  try {
    if(process.stdin.isTTY)throw Error();
    const options=voiceOptions(await read('realtime.json'));
    const key=await confirmCloud(process.stdin,controller,5000,scope);
    const model=seedOptions({...options,enabled:true},key);
    const result=scope==='sample' || scope==='sample-commit'
      ? await (await import('./voice-sample.mjs')).checkSample(model,controller.signal,
        scope==='sample-commit'?{commitAfterMs:240}:{})
      : await checkSession(model,controller.signal);
    console.log(JSON.stringify({phase:'finished',...result}));
  } catch {
    console.log(JSON.stringify({phase:'finished',reason:controller.signal.reason??'preset'}));
    process.exitCode=1;
  } finally {
    controller.abort('done');
    process.stdin.destroy();
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv.length===3 && process.argv[2]==='--probe')await probe('probe');
  else if(process.argv.length===3 && process.argv[2]==='--sample')await probe('sample');
  else if(process.argv.length===3 && process.argv[2]==='--sample-commit')await probe('sample-commit');
  else try {
    if(process.argv.length!==3 || process.argv[2]!=='--check')throw Error();
    const {options}=await readPreset();
    console.log('小雪鱼名称、精简语气和豆包声音参数检查通过。未读取密钥或连接模型。');
    console.log(JSON.stringify(options.delivery));
  } catch {
    console.error('请核对 config/小雪鱼通话 中的 persona.json 和 realtime.json。');
    process.exitCode=1;
  }
}
