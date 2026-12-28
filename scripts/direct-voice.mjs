/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createDirectServer,validatePublicOrigin} from '../src/direct-server.ts';
import {readPreset,oneCall} from './manual-seed.mjs';
import {validKey} from '../src/seed.ts';

const integer=(value,min,max)=>Number.isInteger(value)&&value>=min&&value<=max;

// The single private stdin frame authorizes only this direct mode. EOF,
// further bytes or the caller's abort revoke the local server immediately.
export function confirmDirect(stream,controller,timeout=5000){
  const {signal}=controller;
  return new Promise((resolve,reject)=>{
    const failure=()=>Error('direct authorization denied');
    if(signal.aborted)return reject(failure());
    let bytes=Buffer.alloc(0),accepted=false;
    const stop=()=>controller.abort('user');
    const fail=()=>controller.abort('consent');
    const timer=setTimeout(fail,timeout);
    signal.addEventListener('abort',()=>{
      clearTimeout(timer);bytes.fill(0);reject(failure());
    },{once:true});
    stream.once('end',stop);stream.once('close',stop);stream.once('error',stop);
    stream.on('data',chunk=>{
      if(signal.aborted)return;
      if(accepted){stop();return;}
      if(bytes.length+chunk.length>4096){fail();return;}
      const prior=bytes;bytes=Buffer.concat([prior,chunk]);prior.fill(0);
      const newline=bytes.indexOf(10);
      if(newline<0)return;
      if(newline!==bytes.length-1){fail();return;}
      try{
        const value=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
        if(!value || typeof value!=='object' || Array.isArray(value) ||
           Object.keys(value).some(k=>!['direct','paid','key','maxSeconds','port','publicOrigin',
             'webSearchKey','enableMusic','webSearchEnabled','webSearchType'].includes(k)) ||
           value.direct!==true || value.paid!==true || !validKey(value.key) ||
           (Object.hasOwn(value,'webSearchKey')&&(!validKey(value.webSearchKey)||value.webSearchKey===value.key)) ||
           (Object.hasOwn(value,'enableMusic')&&typeof value.enableMusic!=='boolean') ||
           (Object.hasOwn(value,'webSearchEnabled')&&typeof value.webSearchEnabled!=='boolean') ||
           (value.webSearchEnabled===true&&!validKey(value.webSearchKey)) ||
           (Object.hasOwn(value,'webSearchType')&&!['web_custom_api','web_global_api'].includes(value.webSearchType)) ||
           (Object.hasOwn(value,'maxSeconds')&&!integer(value.maxSeconds,10,600)) ||
           (Object.hasOwn(value,'port')&&!integer(value.port,0,65535))){fail();return;}
        const publicOrigin=Object.hasOwn(value,'publicOrigin')?validatePublicOrigin(value.publicOrigin):undefined;
        accepted=true;clearTimeout(timer);
        resolve({key:value.key,maxSeconds:value.maxSeconds??120,port:value.port??6130,
          ...(value.webSearchKey!==undefined?{webSearchKey:value.webSearchKey}:{}),
          ...(value.enableMusic!==undefined?{enableMusic:value.enableMusic}:{}),
          ...(value.webSearchEnabled!==undefined?{webSearchEnabled:value.webSearchEnabled}:{}),
          ...(value.webSearchType!==undefined?{webSearchType:value.webSearchType}:{}),
          ...(publicOrigin?{publicOrigin}:{})});
      }catch{fail();}
      finally{bytes.fill(0);bytes=Buffer.alloc(0);}
    });
  });
}

// Optional in-memory dependencies let tests prove the real consent/start/stop
// path without ever reading the owner's preset, opening a provider, or paying.
export async function runDirect(stream,controller,report,deps={}){
  let server;
  const {signal}=controller;
  try{
    const grant=await confirmDirect(stream,controller);
    signal.throwIfAborted();
    const preset=await (deps.readPreset??readPreset)();
    signal.throwIfAborted();
    const options={...preset.options};
    if(grant.enableMusic!==undefined)options.enableMusic=grant.enableMusic;
    if(grant.webSearchEnabled!==undefined||grant.webSearchType!==undefined){
      options.webSearch={enabled:grant.webSearchEnabled??options.webSearch?.enabled??false,
        type:grant.webSearchType??options.webSearch?.type??'web_custom_api'};
    }
    let call;
    try{call=(deps.oneCall??oneCall)({...preset,options},grant.key,grant.webSearchKey);}
    finally{grant.key='';grant.webSearchKey=undefined;}
    const {model,prepared}=call;
    server=(deps.createServer??createDirectServer)({model,instructions:prepared?.instructions,
      personaName:preset.name??'鲸语',staticDir:fileURLToPath(new URL('../web-call/',import.meta.url)),
      port:grant.port,maxSeconds:grant.maxSeconds,publicOrigin:grant.publicOrigin,onStatus:report});
    const info=await server.start();
    signal.throwIfAborted();
    // The pairing token is ephemeral, local-only and separate from provider
    // authorization. It is not written to files or included in status.
    report({phase:'ready',url:info.url,port:info.port,token:info.token,
      ...(info.publicUrl?{publicUrl:info.publicUrl}:{})});
    await new Promise(resolve=>{
      if(signal.aborted)resolve();
      else signal.addEventListener('abort',resolve,{once:true});
    });
  }catch{
    if(!signal.aborted)controller.abort('failed');
  }finally{
    const closed=server?await server.close():true;
    const reason=signal.reason==='consent'?'consent':signal.reason==='failed'?'failed':'user';
    report({phase:'finished',reason,closed});
  }
}

async function main(){
  const controller=new AbortController();
  const stop=()=>controller.abort('user');
  process.once('SIGINT',stop);
  const report=data=>console.log(JSON.stringify(data));
  try{
    if(process.argv.length!==3 || process.argv[2]!=='--direct' || process.stdin.isTTY){
      report({phase:'finished',reason:'consent',closed:true});process.exitCode=1;return;
    }
    await runDirect(process.stdin,controller,report);
  }catch{
    report({phase:'finished',reason:'failed',closed:false});process.exitCode=1;
  }finally{
    process.off('SIGINT',stop);process.stdin.destroy();
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main();
