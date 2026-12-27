/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { once, EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { format, bytes } from '../src/pcm.ts';

export const pa = (name, host='Windows WASAPI') => 'pa:'+Buffer.from(JSON.stringify([host,name])).toString('base64url');
export const virtual = {
  inputDevice:pa('CABLE Output (VB-Audio Virtual Cable)'),
  outputDevice:pa('CABLE-A Input (VB-Audio Cable A)'),
};

export async function until(check, timeout=3500) {
  const end=performance.now()+timeout;
  while(!check()) {
    if (performance.now()>end) throw Error('等待媒体状态超时 '+check);
    await delay(10);
  }
}

export async function fakeMedia(t,options={}) {
  const account={platform:'onebot',selfId:'10000001'};
  const target={boot:'boot-a',call:'incoming-a',direction:'incoming'};
  const call={id:'boot-a:0:incoming-a',state:'connected',muted:false,kind:'direct',
    direction:target.direction,targetId:'10000002',...options.call};
  const token=randomBytes(32).toString('hex');
  const writes=[];
  const routes={...virtual,...options.routes};
  const audio=new EventEmitter();
  let clearing=0, sequence=0, opened=0;
  const capture=(overrides={})=>audio.emit('audio',{...format,sequence:sequence++,timestamp:Date.now(),
    data:Buffer.alloc(bytes), ...overrides});
  const playback=(id,state='played',playedBytes=state==='played'?bytes:0)=>audio.emit('playback',{id,state,playedBytes});
  Object.assign(audio,{
    diagnostics:async()=>[],
    start:async()=>{opened++;},
    stop:async()=>{},
    setMuted:async()=>{},
    write:async(data,id)=>{
      const receipt={id,state:'queued',acceptedBytes:data.length,playedBytes:0};
      writes.push({data,id});
      options.onWrite?.(performance.now());
      if (!options.hold) setImmediate(()=>playback(id));
      return receipt;
    },
    clear:async()=>{clearing++; options.onClear?.(performance.now()); await options.beforeClearAck?.();},
  });
  const control=Object.assign(new EventEmitter(),{caps:{},notices:[],calls:new Map([[call.id,call]]),
    start:async()=>{},stop:async()=>{}});
  let port;
  if (process.env.WHALECALL_MEDIA_MODULE && !options.builtin) {
    const {createDaemon}=await import(pathToFileURL(process.env.WHALECALL_MEDIA_MODULE).href);
    const bridge=options.bridge;
    const qq=bridge ? {url:'http://127.0.0.1:'+bridge.binding.port,token:bridge.token} : undefined;
    const daemon=await createDaemon({port:0,token,account,qq,audio:{...routes,...format}},
      {audio,control:bridge?undefined:control});
    port=(await daemon.start()).port;
    t.after(()=>daemon.stop());
  } else {
    const status=type=>({type,version:1,account,audioFormat:format,calls:[...control.calls.values()],
      capabilities:{sendAudio:{supported:true},receiveAudio:{supported:true}}});
    const authorized=req=>req.headers.authorization==='Bearer '+token;
    const server=createServer((req,res)=>{
      if (!authorized(req)||req.url!=='/v1/status') return res.writeHead(403).end();
      res.end(JSON.stringify(status('status')));
    });
    const wss=new WebSocketServer({server,path:'/v1/stream'});
    wss.on('connection',(socket,req)=>{
      if (!authorized(req)) return socket.terminate();
      opened++;
      const send=packet=>socket.send(JSON.stringify(packet));
      send(status('hello'));
      const onAudio=f=>send({type:'audio',frame:{callId:call.id,...f,data:f.data.toString('base64')}});
      const onPlayback=r=>send({type:'playback',receipt:{...r,callId:call.id}});
      const onCall=c=>send({type:'call',call:c});
      audio.on('audio',onAudio).on('playback',onPlayback);
      control.on('call',onCall);
      socket.on('close',()=>{
        audio.off('audio',onAudio).off('playback',onPlayback);
        control.off('call',onCall);
      });
      socket.on('message',async msg=>{
        const {id,args,op}=JSON.parse(msg);
        const reply=data=>send({type:'reply',id,ok:true,data});
        if (op==='audio.routes') reply(routes);
        else if (op==='audio.clear') {await audio.clear(); reply({cleared:true});}
        else if (op==='audio.write' && args.frame.callId===call.id) {
          reply({...await audio.write(Buffer.from(args.frame.data,'base64'),args.playbackId),callId:call.id});
        } else send({type:'reply',id,ok:false});
      });
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    port=server.address().port;
    t.after(async()=>{
      for(const socket of wss.clients) socket.terminate();
      wss.close();
      const closed=once(server,'close');
      server.close();
      server.closeAllConnections();
      await closed;
    });
  }
  return { account, target, call, capture, playback, control, writes, opened:()=>opened, clears:()=>clearing,
    config:{enabled:true,token,port,receiveLine:'CABLE',sendLine:'CABLE-A'} };
}
