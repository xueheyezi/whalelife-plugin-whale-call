/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {readFile,realpath} from 'node:fs/promises';
import {join,relative,isAbsolute} from 'node:path';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import WebSocket,{WebSocketServer,type RawData} from 'ws';
import {defaults,delivery,type Delivery} from './delivery.ts';
import type {SeedOptions,SeedTool} from './seed.ts';
import {DirectSession,type DirectEvent,type DirectMetrics,type DirectSessionOptions} from './direct-session.ts';
import type {Pair} from './persona.ts';

export type EotMode='server'|'client';
export type DirectStatus={
  phase:'connected'|'calling'|'idle'|'ended';
  reason?:string; closed?:boolean; metrics?:DirectMetrics;
};
export type PreparedDirect={tools?:readonly SeedTool[];onToolCalls?:DirectSessionOptions['onToolCalls'];instructions?:string;remember?:(pair:Pair)=>void;finish?:()=>Promise<void>|void;delivery?:Delivery};
type Packet=Record<string,unknown>;
type Asset='index.html'|'app.js'|'worklet.js'|'styles.css'|'manifest.webmanifest'|'icon.svg'|'icon-192.png'|'icon-512.png'|'apple-touch-icon.png'|'day.webp'|'night.webp'|'face.js'|'viseme.js';
export type DirectServerOptions={
  model:SeedOptions; instructions?:string; personaName:string; staticDir:string;
  host?:'127.0.0.1'|'localhost'|'::1'; port?:number; maxSeconds?:number; idleMs?:number;
  allowedOrigins?:readonly string[]; eotMode?:EotMode; bargeIn?:boolean; keepBackgroundCall?:boolean;
  publicOrigin?:string;
  prepareSession?:(signal:AbortSignal)=>Promise<PreparedDirect|undefined>;
  onStatus?:(status:DirectStatus)=>void;
  // In-memory static assets for deterministic tests; production uses staticDir.
  readAsset?:(name:Asset)=>Promise<Buffer|string>;
};
type Client={
  socket:WebSocket; authenticated:boolean; authTimer?:NodeJS.Timeout; idleTimer?:NodeJS.Timeout;
  limitTimer?:NodeJS.Timeout; eotMode:EotMode; bargeIn:boolean; keepBackgroundCall:boolean; session?:DirectSession;
  preparing?:AbortController; onFinish?:PreparedDirect['finish'];
  viaInvite?:boolean;inviteToken?:string;
  finishing:boolean; done?:Promise<void>;
};

const assets:Record<string,{file:Asset;mime:string}>={
  '/':{file:'index.html',mime:'text/html; charset=utf-8'},
  '/app.js':{file:'app.js',mime:'text/javascript; charset=utf-8'},
  '/worklet.js':{file:'worklet.js',mime:'text/javascript; charset=utf-8'},
  '/styles.css':{file:'styles.css',mime:'text/css; charset=utf-8'},
  '/day.webp':{file:'day.webp',mime:'image/webp'},
  '/night.webp':{file:'night.webp',mime:'image/webp'},
  '/face.js':{file:'face.js',mime:'text/javascript; charset=utf-8'},
  '/viseme.js':{file:'viseme.js',mime:'text/javascript; charset=utf-8'},
  '/manifest.webmanifest':{file:'manifest.webmanifest',mime:'application/manifest+json;charset=utf-8'},
  '/icon.svg':{file:'icon.svg',mime:'image/svg+xml;charset=utf-8'},
  '/icon-192.png':{file:'icon-192.png',mime:'image/png'},
  '/icon-512.png':{file:'icon-512.png',mime:'image/png'},
  '/apple-touch-icon.png':{file:'apple-touch-icon.png',mime:'image/png'},
};
const own=(obj:object,key:PropertyKey)=>Object.hasOwn(obj,key);
const record=(value:unknown):Packet=>{
  if(!value || typeof value!=='object' || Array.isArray(value))throw Error();
  return value as Packet;
};
const exact=(msg:Packet,keys:string[])=>Object.keys(msg).every(k=>keys.includes(k));
const mode=(value:unknown):value is EotMode=>value==='server'||value==='client';
const uint=(value:unknown,min:number,max:number):value is number=>
  typeof value==='number' && Number.isInteger(value) && value>=min && value<=max;
// Compatibility with an independently configured HTTPS reverse proxy only.
// This never creates a tunnel, binds a LAN interface, or resolves DNS.
export function validatePublicOrigin(value:unknown):string{
  if(typeof value!=='string'||value.length>2048)throw Error('invalid public origin');
  let u:URL;
  try{u=new URL(value);}catch{throw Error('invalid public origin');}
  const hostname=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/;
  const validHost=u.hostname.length<=254&&(hostname.test(u.hostname)||/^\[[0-9a-f:]+\]$/.test(u.hostname));
  if(u.protocol!=='https:'||u.origin!==value||!u.hostname||u.username||u.password||
     u.pathname!=='/'||u.search||u.hash||!validHost)throw Error('invalid public origin');
  return u.origin;
}
const metricsEmpty=():DirectMetrics=>({connectMs:null,uploadedFrames:0,droppedFrames:0,
  receivedChunks:0,interruptions:0,commitSentCount:0,committedCount:0,lastCommitAckMs:null,
  lastAsrToPacketMs:null,lastCommitToAsrMs:null,lastCommitToPacketMs:null});
function rawBuffer(data:RawData){
  return Buffer.isBuffer(data)?data:Array.isArray(data)?Buffer.concat(data):Buffer.from(data);
}

// A loopback-only, one-client server. Origins and pairing prove access to the
// local page, never grant authority to change provider, credentials or prompts.
export class DirectServer {
  private opts:DirectServerOptions;
  private hostname:string;
  private requestedPort:number;
  private maxSeconds:number;
  private explicitIdleMs?:number;
  private pairing=randomBytes(32).toString('base64url');
  private invite?:{token:string;expiresAt:number};
  private allowedOrigins:Set<string>;
  private publicOrigin?:string;
  private publicHost?:string;
  private delivery:Delivery;
  private eotMode:EotMode;
  private bargeIn:boolean;
  private keepBackgroundCall:boolean;
  private port=0;
  private url='';
  private closing=false;
  private started=false;
  private closingJob?:Promise<boolean>;
  private allClosed=true;
  private active?:Client;
  private clients=new Set<Client>();
  private http=createServer((req,res)=>{void this.serve(req,res);});
  private wss=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:8192});

  constructor(opts:DirectServerOptions){
    this.opts=opts;
    this.hostname=opts.host??'127.0.0.1';
    this.requestedPort=opts.port??6130;
    this.maxSeconds=opts.maxSeconds??120;
    this.explicitIdleMs=opts.idleMs;
    this.eotMode=opts.eotMode??'server';this.bargeIn=opts.bargeIn??true;this.keepBackgroundCall=opts.keepBackgroundCall??false;
    if(!['127.0.0.1','localhost','::1'].includes(this.hostname) ||
       !uint(this.requestedPort,0,65535) || !uint(this.maxSeconds,10,600) ||
       (this.explicitIdleMs!==undefined&&!uint(this.explicitIdleMs,1,600000)) || !mode(this.eotMode) || typeof this.bargeIn!=='boolean' ||
       typeof this.keepBackgroundCall!=='boolean' ||
       typeof opts.personaName!=='string' || !opts.personaName.trim() || opts.personaName.length>80 ||
       /[\x00-\x1f\x7f]/.test(opts.personaName) || typeof opts.staticDir!=='string')throw Error('invalid direct settings');
    this.delivery=delivery(opts.model.delivery??defaults);
    if(opts.publicOrigin!==undefined){
      if(this.hostname!=='127.0.0.1')throw Error('public origin requires loopback');
      this.publicOrigin=validatePublicOrigin(opts.publicOrigin);
      this.publicHost=new URL(this.publicOrigin).host;
    }
    this.allowedOrigins=new Set();
    for(const origin of opts.allowedOrigins??[]){
      const u=new URL(origin);
      if((u.protocol!=='http:'&&u.protocol!=='https:') || u.origin!==origin)throw Error('invalid origin');
      this.allowedOrigins.add(origin);
    }
    this.http.on('upgrade',(req,socket,head)=>{
      if(this.closing || req.method!=='GET' || req.url!=='/ws' || !this.hostAllowed(req) ||
         !this.originAllowed(req.headers.origin) || this.clients.size>=16){
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req,socket,head,ws=>this.accept(ws));
    });
    this.http.on('clientError',(_error,socket)=>socket.destroy());
  }
  async start():Promise<{url:string;port:number;token:string;publicUrl?:string}>{
    if(this.started || this.closing)throw Error('direct server unavailable');
    this.started=true;
    await new Promise<void>((resolve,reject)=>{
      const failed=()=>reject(Error('direct server unavailable'));
      this.http.once('error',failed);
      this.http.listen(this.requestedPort,this.hostname,()=>{
        this.http.off('error',failed);resolve();
      });
    });
    const address=this.http.address();
    if(!address || typeof address==='string')throw Error('direct server unavailable');
    this.port=address.port;
    this.url='http://'+(this.hostname==='::1'?'[::1]':this.hostname)+':'+this.port+'/';
    this.http.on('error',()=>{void this.close();});
    return {url:this.url,port:this.port,token:this.pairing,
      ...(this.publicOrigin?{publicUrl:this.publicOrigin+'/'}:{})};
  }
  issueInvite(ttlMs=300_000){
    if(!this.started||!this.port||this.closing||!uint(ttlMs,1000,900_000))return null;
    let token:string;
    do{token=randomBytes(32).toString('base64url');}while(token===this.pairing||token===this.invite?.token);
    const expiresAt=Date.now()+ttlMs;
    this.invite={token,expiresAt};
    return {localUrl:this.url,...(this.publicOrigin?{mobileUrl:this.publicOrigin+'/'}:{}),token,expiresAt};
  }
  private validInvite(){
    if(this.invite&&Date.now()>=this.invite.expiresAt)this.invite=undefined;
    return this.invite;
  }
  private matchesToken(secret:string,expected:string){
    return Buffer.byteLength(secret)===Buffer.byteLength(expected)&&timingSafeEqual(Buffer.from(secret),Buffer.from(expected));
  }
  status(){return {active:!!this.active?.session?.status().active,
    connected:!!this.active,metrics:this.active?.session?.metrics()??metricsEmpty()};}
  private report(status:DirectStatus){
    try{this.opts.onStatus?.(status);}catch{/* A local observer cannot block provider cleanup. */}
  }
  private hostAllowed(req:IncomingMessage){
    const host=req.headers.host?.toLowerCase();
    return !!host && (host===this.publicHost||['127.0.0.1','localhost','[::1]'].some(h=>host===h+':'+this.port ||
      (this.port===80&&host===h)));
  }
  private originAllowed(origin:unknown){
    if(typeof origin!=='string')return false;
    return origin===this.publicOrigin||['127.0.0.1','localhost','[::1]'].some(h=>origin==='http://'+h+':'+this.port ||
      (this.port===80&&origin==='http://'+h)) || this.allowedOrigins.has(origin);
  }
  private headers(res:ServerResponse){
    const connect=['ws://127.0.0.1:'+this.port,'ws://localhost:'+this.port,
      ...(this.publicHost?['wss://'+this.publicHost]:[])].join(' ');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; "+
      "connect-src 'self' "+connect+"; manifest-src 'self'; worker-src 'self'; media-src 'self' blob:; img-src 'self' data:; "+
      "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Permissions-Policy','microphone=(self)');
  }
  private async serve(req:IncomingMessage,res:ServerResponse){
    this.headers(res);
    if(!this.hostAllowed(req)){res.writeHead(403).end();return;}
    if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405).end();return;}
    const path=req.url??'';
    if(!own(assets,path)){res.writeHead(404).end();return;}
    const asset=assets[path];
    try{
      let body:Buffer|string;
      if(this.opts.readAsset)body=await this.opts.readAsset(asset.file);
      else{
        const base=await realpath(this.opts.staticDir),file=await realpath(join(base,asset.file));
        const path=relative(base,file);
        if(!path || path==='..' || path.startsWith('../') || path.startsWith('..\\') || isAbsolute(path))throw Error();
        body=await readFile(file);
      }
      res.setHeader('Content-Type',asset.mime);res.setHeader('Content-Length',Buffer.byteLength(body));
      res.writeHead(200).end(req.method==='HEAD'?undefined:body);
    }catch{res.writeHead(404).end();}
  }
  private send(client:Client,data:Packet|Buffer){
    if(client.socket.readyState!==WebSocket.OPEN)return false;
    try{client.socket.send(Buffer.isBuffer(data)?data:JSON.stringify(data));return true;}
    catch{void this.finish(client,'disconnect');return false;}
  }
  private deny(client:Client,reason:'auth'|'busy'|'protocol'|'persona'){
    this.send(client,{type:'error',reason});
    void this.finish(client,reason,false);
    client.socket.close(1008);
  }
  private accept(socket:WebSocket){
    if(this.closing){socket.close(1001);return;}
    const client:Client={socket,authenticated:false,eotMode:this.eotMode,bargeIn:this.bargeIn,keepBackgroundCall:this.keepBackgroundCall,finishing:false};
    this.clients.add(client);
    socket.on('error',()=>{void this.finish(client,'disconnect');});
    socket.on('close',()=>{void this.finish(client,'disconnect');});
    client.authTimer=setTimeout(()=>this.deny(client,'auth'),3000);client.authTimer.unref();
    socket.on('message',(raw,binary)=>{
      if(client.finishing)return;
      try{
        const data=rawBuffer(raw);
        if(!client.authenticated){
          if(binary){this.deny(client,'auth');return;}
          let auth:Packet;try{auth=record(JSON.parse(data.toString()));}catch{this.deny(client,'auth');return;}
          const secret=auth.token;
          if(auth.type!=='auth' || Object.keys(auth).length!==2 || typeof secret!=='string' ||
             !/^[A-Za-z0-9_-]{43}$/.test(secret)){
            this.deny(client,'auth');return;
          }
          const invite=this.validInvite(),paired=this.matchesToken(secret,this.pairing);
          if(!paired&&(!invite||!this.matchesToken(secret,invite.token))){this.deny(client,'auth');return;}
          if(this.active){this.deny(client,'busy');return;}
          if(!paired){client.viaInvite=true;client.inviteToken=secret;}
          clearTimeout(client.authTimer);client.authenticated=true;this.active=client;
          this.refreshIdle(client);
          this.send(client,{type:'ready',personaName:this.opts.personaName,maxSeconds:this.maxSeconds,
            delivery:{...this.delivery},eotMode:client.eotMode,bargeIn:client.bargeIn,keepBackgroundCall:client.keepBackgroundCall});
          this.report({phase:'connected'});
          return;
        }
        if(binary){
          if(data.length<2 || data.length>6400 || data.length%2){this.deny(client,'protocol');return;}
          if(!client.session?.status().active){this.send(client,{type:'error',reason:'not-started'});return;}
          this.refreshIdle(client);client.session.sendAudio(data);return;
        }
        const msg=record(JSON.parse(data.toString()));
        this.command(client,msg);
      }catch{this.deny(client,client.authenticated?'protocol':'auth');}
    });
  }
  private clientIdleMs(client:Client){
    return this.explicitIdleMs??(client.keepBackgroundCall?45000:15000);
  }
  private refreshIdle(client:Client){
    clearTimeout(client.idleTimer);
    client.idleTimer=setTimeout(()=>{void this.finish(client,'idle');},this.clientIdleMs(client));client.idleTimer.unref();
  }
  private config(client:Client,msg:Packet){
    if(!exact(msg,['type','eotMode','bargeIn','keepBackgroundCall']) ||
       (own(msg,'eotMode')&&!mode(msg.eotMode)) ||
       (own(msg,'bargeIn')&&typeof msg.bargeIn!=='boolean') ||
       (own(msg,'keepBackgroundCall')&&typeof msg.keepBackgroundCall!=='boolean'))return false;
    if(mode(msg.eotMode))client.eotMode=msg.eotMode;
    if(typeof msg.bargeIn==='boolean')client.bargeIn=msg.bargeIn;
    if(typeof msg.keepBackgroundCall==='boolean')client.keepBackgroundCall=msg.keepBackgroundCall;
    return true;
  }
  private event(client:Client,event:DirectEvent){
    if(event.kind==='stopped'){
      if(!client.finishing)void this.finish(client,event.issue??'stopped');
    }else if(!client.finishing)this.send(client,{type:'event',...event,metrics:client.session?.metrics()});
  }
  private audio(client:Client,turnId:number,pcm:Buffer){
    if(client.finishing)return false;
    if(client.socket.bufferedAmount>512*1024){void this.finish(client,'backlog');return false;}
    const frame=Buffer.allocUnsafe(4+pcm.length);
    frame.writeUInt32LE(turnId,0);pcm.copy(frame,4);
    return this.send(client,frame);
  }
  private async startSession(client:Client){
    // Authentication by invitation is only a reservation. Recheck the
    // current token and expiry, and consume it synchronously before any
    // await or provider connection. A replaced/expired socket cannot call.
    if(client.viaInvite){
      const invite=this.validInvite();
      if(!invite||!client.inviteToken||!this.matchesToken(client.inviteToken,invite.token)){
        this.deny(client,'auth');return;
      }
      this.invite=undefined;client.inviteToken=undefined;
    }
    const job=client.preparing=new AbortController();
    this.refreshIdle(client);
    client.limitTimer=setTimeout(()=>{void this.finish(client,'limit');},this.maxSeconds*1000);
    client.limitTimer.unref();this.report({phase:'calling'});
    try{
      const prepared:PreparedDirect|undefined=this.opts.prepareSession?await this.opts.prepareSession(job.signal):
        {instructions:this.opts.instructions};
      if(job.signal.aborted||client.finishing||this.closing||this.active!==client)return;
      if(!prepared || (prepared.instructions!==undefined&&typeof prepared.instructions!=='string')||
         (prepared.remember!==undefined&&typeof prepared.remember!=='function')||
         (prepared.finish!==undefined&&typeof prepared.finish!=='function')||
         (prepared.tools!==undefined&&(!Array.isArray(prepared.tools)||typeof prepared.onToolCalls!=='function'))||
         (prepared.onToolCalls!==undefined&&(!Array.isArray(prepared.tools)||typeof prepared.onToolCalls!=='function'))){
        this.deny(client,'persona');return;
      }
      const model=prepared.delivery===undefined?this.opts.model:{...this.opts.model,delivery:delivery(prepared.delivery)};
      client.session=new DirectSession({tools:prepared.tools,onToolCalls:prepared.onToolCalls,model,
        instructions:prepared.instructions,remember:prepared.remember,
        onEvent:event=>this.event(client,event),onAudio:(id,pcm)=>this.audio(client,id,pcm)});
      client.onFinish=prepared.finish;
      client.session.start();
    }catch{
      if(!job.signal.aborted&&!client.finishing&&this.active===client)this.deny(client,'persona');
    }
  }
  private command(client:Client,msg:Packet){
    switch(msg.type){
      case 'ping':
        if(!exact(msg,['type']))break;
        this.refreshIdle(client);this.send(client,{type:'pong'});return;
      case 'start':
        if(!this.config(client,msg))break;
        if(client.session||client.preparing){this.send(client,{type:'error',reason:'busy'});return;}
        void this.startSession(client);return;
      case 'config':
        if(!this.config(client,msg))break;
        this.refreshIdle(client);this.send(client,{type:'config',eotMode:client.eotMode,bargeIn:client.bargeIn,keepBackgroundCall:client.keepBackgroundCall});return;
      case 'commit':
        if(!exact(msg,['type']))break;
        this.refreshIdle(client);client.session?.commitInput();return;
      case 'interrupt':
        if(!exact(msg,['type','source'])||(own(msg,'source')&&msg.source!=='manual'&&msg.source!=='barge_in'))break;
        this.refreshIdle(client);
        if(msg.source!=='barge_in'||client.bargeIn)client.session?.interrupt(msg.source==='barge_in'?'barge_in':'manual');
        return;
      case 'played':
        if(!exact(msg,['type','turnId'])||Object.keys(msg).length!==2||!uint(msg.turnId,1,0xffffffff))break;
        this.refreshIdle(client);client.session?.markPlayed(msg.turnId);return;
      case 'stop':
        if(!exact(msg,['type']))break;
        void this.finish(client,'user');return;
    }
    this.deny(client,'protocol');
  }
  private finish(client:Client,reason:string,notify=true):Promise<void>{
    if(client.finishing)return client.done??Promise.resolve();
    client.finishing=true;clearTimeout(client.authTimer);clearTimeout(client.idleTimer);clearTimeout(client.limitTimer);
    client.preparing?.abort();
    client.done=(async()=>{
      const session=client.session;
      session?.stop();
      const closed=await (session?.whenClosed()??Promise.resolve(false));
      const done=client.onFinish;
      client.onFinish=undefined;
      if(done){
        let timer:NodeJS.Timeout|undefined;
        try{
          await Promise.race([Promise.resolve().then(done),new Promise<void>(resolve=>{
            timer=setTimeout(resolve,4000);timer.unref();
          })]);
        }catch{/* A failed history write cannot block teardown. */}
        finally{clearTimeout(timer);}
      }
      if(session && !closed)this.allClosed=false;
      if(client.authenticated)this.report({phase:'ended',reason,closed,metrics:session?.metrics()??metricsEmpty()});
      if(client.authenticated && notify && client.socket.readyState===WebSocket.OPEN){
        // Let the final frame reach the transport before close/termination;
        // a stalled client must not hold the server or the call open forever.
        await new Promise<void>(resolve=>{
          const timer=setTimeout(resolve,250);timer.unref();
          const done=()=>{clearTimeout(timer);resolve();};
          try{client.socket.send(JSON.stringify({type:'ended',reason,closed,metrics:session?.metrics()??metricsEmpty()}),done);}
          catch{done();}
        });
      }
      if(client.socket.readyState===WebSocket.OPEN)client.socket.close(1000);
      if(this.active===client){this.active=undefined;if(!this.closing)this.report({phase:'idle'});}
      this.clients.delete(client);
    })();
    return client.done;
  }
  close():Promise<boolean>{
    if(this.closingJob)return this.closingJob;
    this.closing=true;this.invite=undefined;
    this.closingJob=(async()=>{
      const clients=[...this.clients];
      await Promise.all(clients.map(client=>this.finish(client,'closed')));
      for(const socket of this.wss.clients)socket.terminate();
      await new Promise<void>(resolve=>this.wss.close(()=>resolve()));
      await new Promise<void>(resolve=>{this.http.close(()=>resolve());this.http.closeAllConnections();});
      this.pairing='';
      return this.allClosed;
    })();
    return this.closingJob;
  }
}

export function createDirectServer(options:DirectServerOptions){return new DirectServer(options);}
