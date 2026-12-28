/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createDirectServer,validatePublicOrigin} from '../src/direct-server.ts';
import {readPreset,oneCall} from './manual-seed.mjs';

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
      if(bytes.length+chunk.length>1024){fail();return;}
      const prior=bytes;bytes=Buffer.concat([prior,chunk]);prior.fill(0);
      const newline=bytes.indexOf(10);
      if(newline<0)return;
      if(newline!==bytes.length-1){fail();return;}
      try{
        const value=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
        if(!value || typeof value!=='object' || Array.isArray(value) ||
           Object.keys(value).some(k=>!['direct','paid','key','maxSeconds','port','publicOrigin'].includes(k)) ||
           value.direct!==true || value.paid!==true || typeof value.key!=='string' ||
           !/^[\x21-\x7e]{16,512}$/.test(value.key) ||
           (Object.hasOwn(value,'maxSeconds')&&!integer(value.maxSeconds,10,600)) ||
           (Object.hasOwn(value,'port')&&!integer(value.port,0,65535))){fail();return;}
        const publicOrigin=Object.hasOwn(value,'publicOrigin')?validatePublicOrigin(value.publicOrigin):undefined;
        accepted=true;clearTimeout(timer);
        resolve({key:value.key,maxSeconds:value.maxSeconds??120,port:value.port??6130,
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
    const {model,prepared}=(deps.oneCall??oneCall)(preset,grant.key);
    grant.key='';
    server=(deps.createServer??createDirectServer)({model,instructions:prepared?.instructions,
      personaName:'小雪鱼',staticDir:fileURLToPath(new URL('../web-call/',import.meta.url)),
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
