/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type {Context} from 'whalelife';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {defaults,delivery,type Delivery} from './delivery.ts';
import {supportsMusic,type SeedOptions} from './seed.ts';
import {createDirectServer,type DirectServerOptions,type DirectStatus,type DirectServer} from './direct-server.ts';
import {DirectPersonaPlan,type DirectConfig} from './direct-persona.ts';
import {DirectToolBridge} from './direct-tools.ts';
import type {DirectMetrics} from './direct-session.ts';

export const directActions=['directStart','directStop'] as const;
export type DirectAction=typeof directActions[number];
type Phase='idle'|'starting'|'running'|'connected'|'calling'|'ending'|'failed'|'mismatch';
type Server=Pick<DirectServer,'start'|'close'|'issueInvite'>;
export type InviteResult={ok:true;url:string;token:string;kind:'mobile'|'local';expiresInSec:number;autoStarted:boolean}|
  {ok:false;reason:'disabled'|'closed'|'ending'|'busy'|'mismatch'|'failed'};
type Pairing={localUrl:string;mobileUrl?:string;token:string};
type Result={reason:string;closed:boolean;metrics?:Partial<DirectMetrics>};
export type DirectHostOptions={
  ctx:Context;config:DirectConfig;model:SeedOptions;staticDir:string;
  createServer?:(options:DirectServerOptions)=>Server;
  inviteTtlMs?:number;inviteIdleAfterCallMs?:number;
};
const messages:Record<Phase,string>={
  idle:'本机直连尚未启动。开始后仍需在配对网页手动发起通话。',
  starting:'正在核对人格并启动本机服务…',
  running:'本机直连就绪，可通过单独的配对接口打开网页。',
  connected:'网页已配对，等待用户手动开始通话。',
  calling:'正在使用直连语音，可随时停止服务。',
  ending:'正在停止直连并等待云端关闭确认…',
  failed:'本机直连未能启动，请核对配置和端口。',
  mismatch:'无法核对唯一通话人格，请核对人格编号及名称。'
};
const countKeys=['uploadedFrames','droppedFrames','receivedChunks','interruptions','commitSentCount','committedCount'] as const;
const timingKeys=['connectMs','lastCommitAckMs','lastAsrToPacketMs','lastCommitToAsrMs','lastCommitToPacketMs'] as const;
function result(status:DirectStatus):Result|undefined{
  if(status.phase!=='ended'||typeof status.closed!=='boolean')return;
  const reasons=['user','limit','idle','closed','disconnect','timeout','auth','busy','network','permission','rate',
    'speaker','service','server','protocol','backlog','request','stopped','persona'];
  const reason=typeof status.reason==='string'&&reasons.includes(status.reason)?status.reason:'failed';
  const summary:Result={reason,closed:status.closed};
  const data=status.metrics;
  if(data&&typeof data==='object'){
    const metrics:Partial<DirectMetrics>={};
    for(const key of countKeys){
      const value=data[key];
      if(Number.isSafeInteger(value)&&value>=0)metrics[key]=value;
    }
    for(const key of timingKeys){
      const value=data[key];
      if(value===null||(Number.isSafeInteger(value)&&value>=0&&value<=600000))metrics[key]=value;
    }
    summary.metrics=metrics;
  }
  return summary;
}
function checkedPairing(info:Awaited<ReturnType<Server['start']>>,config:DirectConfig):Pairing{
  if(!Number.isInteger(info.port)||info.port<1||info.port>65535||
     info.url!=='http://127.0.0.1:'+info.port+'/'||typeof info.token!=='string'||
     !/^[A-Za-z0-9_-]{43}$/.test(info.token)||
     (config.publicOrigin?info.publicUrl!==config.publicOrigin+'/':info.publicUrl!==undefined))throw Error();
  return {localUrl:info.url,...(info.publicUrl?{mobileUrl:info.publicUrl}:{}),token:info.token};
}

// Host control and the secret-bearing pairing endpoint are deliberately
// separate. UI status/action responses are entirely non-private.
export class DirectHost{
  private opts:DirectHostOptions;
  private config:DirectConfig;
  private persona:DirectPersonaPlan;
  private toolBridge:DirectToolBridge;
  private baseDelivery:Delivery;
  private activeDelivery?:Delivery;
  private revision=randomUUID();
  private phase:Phase='idle';
  private port:number;
  private pair?:Pairing;
  private lastResult?:Result;
  private lastClosed=true;
  private job?:AbortController;
  private done?:Promise<boolean>;
  private closed=false;
  private server?:Server;
  private autoStarted=false;
  private autoTimer?:NodeJS.Timeout;
  private inviteExpiresAt=0;
  private called=false;
  private inviting=false;
  private inviteTtlMs:number;
  private inviteIdleAfterCallMs:number;

  constructor(options:DirectHostOptions){
    this.opts=options;
    this.inviteTtlMs=options.inviteTtlMs??300_000;
    this.inviteIdleAfterCallMs=options.inviteIdleAfterCallMs??60_000;
    if(!Number.isInteger(this.inviteTtlMs)||this.inviteTtlMs<1000||this.inviteTtlMs>900_000||
       !Number.isInteger(this.inviteIdleAfterCallMs)||this.inviteIdleAfterCallMs<1||this.inviteIdleAfterCallMs>900_000)throw Error('invalid invitation durations');
    this.config={...options.config};this.port=this.config.port;
    this.baseDelivery=delivery(options.model.delivery??defaults);
    this.persona=new DirectPersonaPlan(options.ctx,this.config);
    this.toolBridge=new DirectToolBridge({ctx:options.ctx,config:this.config,
      verify:async signal=>{
        const c=this.config;
        if(signal.aborted||options.ctx.signal.aborted)return false;
        const [ids,list]=await Promise.all([options.ctx.sessions.list(),Promise.resolve().then(()=>options.ctx.personas.list())]);
        return !signal.aborted&&!options.ctx.signal.aborted&&
          ids.filter(s=>s.id===c.sessionId).length===1&&
          list.filter(p=>p.name===c.matchName||p.id===c.personaId).length===1&&
          list.some(p=>p.id===c.personaId&&p.name===c.matchName);
      }});

  }
  status(){
    const actions:DirectAction[]=this.closed||this.opts.ctx.signal.aborted||this.phase==='ending'?[]:
      this.job?['directStop']:['directStart'];
    const message=messages[this.phase]+(!this.lastClosed&&this.phase!=='starting'?' 上次云端关闭未确认，请核对服务用量。':'');
    return {phase:'direct' as const,revision:this.revision,actions,message,direct:{phase:this.phase,
      port:this.port,maxSeconds:this.config.maxSeconds,hasRemote:!!this.config.publicOrigin,
      toolBridge:this.config.toolBridge,toolBridgeAvailable:this.toolBridge.available,allowChatInvite:this.config.allowChatInvite,expressiveness:this.config.expressiveness,eotMode:this.config.eotMode,bargeIn:this.config.bargeIn,keepBackgroundCall:this.config.keepBackgroundCall,persona:this.persona.status(),
      features:{strictAudit:this.opts.model.strictAudit!==false,enableMusic:Boolean(this.opts.model.enableMusic),
        musicEffective:Boolean(this.opts.model.enableMusic&&supportsMusic(this.opts.model.voice,
          (this.activeDelivery??this.baseDelivery).tone,this.opts.model.ttsModel)),
        webSearchEnabled:Boolean(this.opts.model.webSearch),webSearchType:this.opts.model.webSearch?.type??null,
        voiceKind:this.opts.model.ttsModel==='doubao-seed-tts-3.0'?'tts3':/^S_/.test(this.opts.model.voice)?'cloned':'s2s'},
      delivery:{...this.baseDelivery},...(this.activeDelivery?{activeDelivery:{...this.activeDelivery}}:{}),
      ...(this.lastResult?{lastResult:{...this.lastResult,...(this.lastResult.metrics?{metrics:{...this.lastResult.metrics}}:{})}}:{})}};
  }
  pairing():Pairing|null{
    if(this.closed||this.opts.ctx.signal.aborted||!this.job||this.job.signal.aborted||
       !['running','connected','calling'].includes(this.phase)||!this.pair)return null;
    return {...this.pair};
  }
  act(action:string,revision:string,customDelivery?:unknown):boolean{
    if(revision!==this.revision||!this.status().actions.some(a=>a===action))return false;
    if(action==='directStop'){
      if(customDelivery!==undefined)return false;
      this.clearAutoTimer();this.revision=randomUUID();this.phase='ending';this.pair=undefined;this.job?.abort();
      return true;
    }
    let selected:Delivery;
    try{selected=customDelivery===undefined?{...this.baseDelivery}:delivery(customDelivery);}
    catch{return false;}
    this.startJob(selected,false);return true;
  }
  private startJob(selected:Delivery,autoStarted:boolean){
    this.clearAutoTimer();this.autoStarted=autoStarted;this.called=false;this.inviteExpiresAt=0;
    this.revision=randomUUID();this.phase='starting';this.activeDelivery=selected;
    this.lastResult=undefined;this.lastClosed=true;this.pair=undefined;
    const job=this.job=new AbortController();
    this.done=this.run(job,selected);
  }
  private clearAutoTimer(){
    clearTimeout(this.autoTimer);this.autoTimer=undefined;
  }
  private armAutoTimer(ms:number){
    this.clearAutoTimer();
    const job=this.job;
    if(!this.autoStarted||!job||job.signal.aborted||this.phase!=='running')return;
    this.autoTimer=setTimeout(()=>{
      this.autoTimer=undefined;
      if(this.autoStarted&&this.job===job&&this.phase==='running')this.act('directStop',this.revision);
    },Math.max(0,ms));
    this.autoTimer.unref();
  }
  private inviteFailure(signal?:AbortSignal):Extract<InviteResult,{ok:false}>|undefined{
    if(!this.config.allowChatInvite)return {ok:false,reason:'disabled'};
    if(this.closed||this.opts.ctx.signal.aborted||signal?.aborted)return {ok:false,reason:'closed'};
    if(this.phase==='ending')return {ok:false,reason:'ending'};
    if(this.phase==='connected'||this.phase==='calling')return {ok:false,reason:'busy'};
  }
  async invite(signal?:AbortSignal):Promise<InviteResult>{
    const failure=this.inviteFailure(signal);
    if(failure)return failure;
    if(this.inviting)return {ok:false,reason:'busy'};
    this.inviting=true;
    try{
      if(!this.job)this.startJob({...this.baseDelivery},true);
      const job=this.job,active=AbortSignal.any([this.opts.ctx.signal,...(signal?[signal]:[])]);
      const deadline=Date.now()+6000;
      while(this.phase==='starting'&&this.job===job&&Date.now()<deadline){
        await delay(20,undefined,{signal:active});
      }
      const blocked=this.inviteFailure(signal);
      if(blocked)return blocked;
      if(this.phase==='mismatch')return {ok:false,reason:'mismatch'};
      if(this.phase!=='running'||!this.server||!this.pair||job!==this.job){
        if(this.phase==='starting'&&this.autoStarted&&this.job===job)this.act('directStop',this.revision);
        return {ok:false,reason:'failed'};
      }
      const info=this.server.issueInvite(this.inviteTtlMs);
      if(!info||info.token===this.pair.token||!Number.isSafeInteger(info.expiresAt)||info.expiresAt<=Date.now())return {ok:false,reason:'failed'};
      const pair=checkedPairing({url:info.localUrl,publicUrl:info.mobileUrl,port:this.port,token:info.token},this.config);
      this.inviteExpiresAt=info.expiresAt;this.called=false;
      this.armAutoTimer(info.expiresAt-Date.now());
      return {ok:true,url:(pair.mobileUrl??pair.localUrl)+'#token='+pair.token,token:pair.token,kind:pair.mobileUrl?'mobile':'local',
        expiresInSec:Math.ceil((info.expiresAt-Date.now())/1000),autoStarted:this.autoStarted};
    }catch{return this.inviteFailure(signal)??{ok:false,reason:'failed'};}
    finally{this.inviting=false;}
  }
  private report(job:AbortController,status:DirectStatus){
    if(this.job!==job)return;
    const summary=result(status);
    if(summary)this.lastResult=summary;
    if(job.signal.aborted||this.opts.ctx.signal.aborted||this.phase==='ending')return;
    if(!this.pair)return;
    if(status.phase==='connected'){this.phase='connected';this.clearAutoTimer();}
    else if(status.phase==='calling'){this.phase='calling';this.called=true;this.clearAutoTimer();}
    else if(status.phase==='idle'){
      this.phase='running';
      // A browser can reconnect before using its ticket. After a real call,
      // the shorter post-call idle window applies.
      this.armAutoTimer(this.called?this.inviteIdleAfterCallMs:Math.max(0,this.inviteExpiresAt-Date.now()));
    }
  }
  private async run(job:AbortController,selected:Delivery):Promise<boolean>{
    const active=AbortSignal.any([job.signal,this.opts.ctx.signal]);
    let server:Server|undefined,end:Phase='failed',closed=true;
    try{
      const name=await this.persona.resolveName(active);
      if(!active.aborted){
        if(!name)end='mismatch';
        else{
          const config=this.config;
          server=(this.opts.createServer??createDirectServer)({
            model:{...this.opts.model,delivery:{...selected}},personaName:name,staticDir:this.opts.staticDir,
            host:'127.0.0.1',port:config.port,maxSeconds:config.maxSeconds,publicOrigin:config.publicOrigin,
            eotMode:config.eotMode,bargeIn:config.bargeIn,keepBackgroundCall:config.keepBackgroundCall,
            prepareSession:async signal=>{
              const call=AbortSignal.any([signal,active]);
              const prepared=await this.persona.prepare(call);
              if(!prepared||call.aborted)return;
              return {...prepared,...this.toolBridge.prepareCall(),delivery:{...selected}};
            },
            onStatus:status=>this.report(job,status),
          });
          const info=await server.start();
          if(!active.aborted){
            this.pair=checkedPairing(info,config);this.server=server;this.port=info.port;this.phase='running';end='idle';
            this.inviteExpiresAt=Date.now()+this.inviteTtlMs;this.armAutoTimer(this.inviteTtlMs);
            await new Promise<void>(resolve=>{
              if(active.aborted)resolve();
              else active.addEventListener('abort',()=>resolve(),{once:true});
            });
          }
        }
      }
    }catch{end='failed';}
    finally{
      this.clearAutoTimer();this.pair=undefined;this.server=undefined;
      if(server){
        if(this.job===job)this.phase='ending';
        try{closed=(await server.close())===true;}catch{closed=false;}
      }
      if(this.job===job){
        this.lastClosed=closed;
        if(!closed&&!this.lastResult)this.lastResult={reason:'closed',closed:false};
        this.phase=active.aborted?'idle':end;
        this.autoStarted=false;this.called=false;this.inviteExpiresAt=0;
        this.activeDelivery=undefined;this.port=this.config.port;this.job=undefined;this.revision=randomUUID();
      }
    }
    return closed;
  }
  async close():Promise<boolean>{
    this.closed=true;this.toolBridge.close();this.clearAutoTimer();this.pair=undefined;
    if(this.job){this.phase='ending';this.job.abort();}
    return await (this.done??Promise.resolve(this.lastClosed));
  }
}
