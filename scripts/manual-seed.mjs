/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {record} from '../src/bridge.ts';
import {seedOptions} from '../src/seed.ts';
import {delivery} from '../src/delivery.ts';
import {prepareStyle} from '../src/persona.ts';

export function manualPreset(rawVoice,rawPersona) {
  const settings=record(rawVoice);
  const {matchName,style}=record(rawPersona);
  if(matchName!=='小雪鱼' || settings.provider!=='seeduplex' ||
    settings.voice!=='zh_female_vv_jupiter_bigtts' ||
    Object.keys(settings).some(k=>!['provider','enabled','voice','delivery'].includes(k)))
    throw Error('预设不匹配');
  const options={provider:'seeduplex',voice:settings.voice,delivery:delivery(settings.delivery)};
  return {options,prepared:prepareStyle(matchName,style)};
}

export async function readPreset() {
  const read=async file=>JSON.parse(await readFile(new URL('../config/小雪鱼通话/'+file,import.meta.url),'utf8'));
  return manualPreset(await read('realtime.json'),await read('persona.json'));
}

export function oneCall({options,prepared},key) {
  if(typeof key!=='string')throw Error('缺少本次密钥');
  return {model:seedOptions({...options,enabled:true},key),prepared};
}

// The private stdin pipe has a single authorization frame. Any subsequent
// data, a closed panel or a broken pipe revokes the session immediately.
export function confirmCloud(stream,controller,timeout=5000) {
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
      if(input.length+chunk.length>1024)return fail();
      const previous=input;
      input=Buffer.concat([previous,chunk]);
      previous.fill(0);
      const newline=input.indexOf(10);
      if(newline===-1)return;
      if(newline!==input.length-1)return fail();
      try {
        const value=JSON.parse(input.toString('utf8'));
        if(value?.peer!==true || value.upload!==true || value.paid!==true ||
           Object.keys(value).length!==4 || typeof value.key!=='string' ||
           !/^[\x21-\x7e]{16,512}$/.test(value.key))return fail();
        accepted=true;
        clearTimeout(timer);
        resolve(value.key);
      } catch { fail() }
      finally { input.fill(0);input=Buffer.alloc(0); }
    });
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    if(process.argv.length!==3 || process.argv[2]!=='--check')throw Error();
    const {options}=await readPreset();
    console.log('小雪鱼名称、精简语气和豆包声音参数检查通过。未读取密钥或连接模型。');
    console.log(JSON.stringify(options.delivery));
  } catch {
    console.error('请核对 config/小雪鱼通话 中的 persona.json 和 realtime.json。');
    process.exitCode=1;
  }
}
