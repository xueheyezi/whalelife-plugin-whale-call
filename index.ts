/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context, ToolSession } from 'whalelife';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { actions, type Action } from './src/bridge.ts';
import { ManualDesk, manualOptions, deskActions, type DeskAction } from './src/manual.ts';
import { openWindowsPanel } from './src/manual-win.ts';
import { CallControl, parseBinding, restorePending, audioActions, type AudioAction, type View } from './src/control.ts';
import { readFile } from 'node:fs/promises';
import { Media, mediaOptions } from './src/media.ts';
import { seedOptions, type SeedOptions } from './src/seed.ts';
import { parsePersona, PersonaPlan } from './src/persona.ts';
import { delivery } from './src/delivery.ts';
import { diagnose } from './src/diagnostics.ts';
import { fileURLToPath } from 'node:url';
import { DirectHost, directActions, type DirectAction } from './src/direct-host.ts';
import { parseDirectConfig } from './src/direct-persona.ts';
import { randomUUID } from 'node:crypto';
import { readSecret,readSetupView,saveSetup,type SetupState } from './src/setup.ts';

const dataDir=fileURLToPath(new URL('./data/',import.meta.url));

function send(res: ServerResponse, status: number, body: unknown) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function voiceConfig(ctx:Context, tokens:string[]):Promise<SeedOptions|'invalid'|undefined> {
  try {
    const config=await ctx.config.read('realtime.json') as {enabled?:boolean;webSearch?:unknown}|null;
    if (config?.enabled!==true) return;
    const key=await readSecret(dataDir,'realtime.key');
    if (!key||tokens.includes(key)) return 'invalid';
    let searchKey:string|undefined;
    if(config.webSearch&&typeof config.webSearch==='object'&&
       (config.webSearch as {enabled?:unknown}).enabled===true){
      searchKey=await readSecret(dataDir,'websearch.key');
      if(!searchKey||tokens.includes(searchKey)||searchKey===key)return 'invalid';
    }
    ctx.signal.throwIfAborted();
    return seedOptions(config,key,searchKey);
  } catch {
    ctx.signal.throwIfAborted();
    return 'invalid';
  }
}

type Control=CallControl|ManualDesk|DirectHost;
type Loaded={control:Control;dispose:()=>unknown;mode:'call'|'manual'|'direct'};
async function start(ctx: Context,rawCall:unknown,rawDesk:unknown,rawDirect:unknown,canInvite:()=>boolean):Promise<Loaded|null> {
  const binding = parseBinding(rawCall ?? {});
  const configDesk=manualOptions(rawDesk);
  const configDirect=parseDirectConfig(rawDirect);
  // Resolve every mode conflict before reading any service credentials.
  if ([binding,configDesk,configDirect].filter(Boolean).length>=2) throw Error('通话模式不能同时启用');
  if(configDirect){
    const model=await voiceConfig(ctx,[]);
    if(!model||model==='invalid')throw Error('直连语音设置无效');
    const host=new DirectHost({ctx,config:configDirect,model,
      staticDir:fileURLToPath(new URL('./web-call/',import.meta.url))});
    let disposeTool:(()=>void)|undefined;
    const denied=(reason:string,message:string)=>({content:{ok:false,reason,message},receipt:{invited:false,reason}});
    try{
      if(configDirect.allowChatInvite&&typeof ctx.tools?.registerTransient==='function'){
        disposeTool=ctx.tools.registerTransient<Record<string,unknown>,Record<string,unknown>,Record<string,unknown>>({
          name:'whale_call_invite',danger:'safe',schema:{},
          description:'为当前已绑定的私聊生成一条一次性实时语音通话邀请链接（5 分钟内有效）。仅当用户希望语音通话，或你想主动邀请用户语音通话时调用。请将返回的 url 原样发给用户，用户点击即可跳转进入通话页并手动点开始通话。',
          origin:{platform:'鲸语直连',action:'生成通话邀请链接'},
          run:async(_args,session:ToolSession)=>{
            try{
              // WhaleLife marks every registerTransient invocation with transientContext:true
              // so delegated fact writes know not to persist. Reject plugin-originated runs,
              // isolated/task scopes, group chats and unbound sessions/personas instead.
              const privatePeer=typeof session?.peer==='string'&&
                (session.channel==='web'?session.peer===session.id:
                  typeof session.channel==='string'&&!!session.channel&&session.channel!=='plugin'&&
                  /^direct:[^\s\x00-\x1f\x7f]+$/u.test(session.peer));
              if(session?.id!==configDirect.sessionId||session?.personaId!==configDirect.personaId||
                 session?.contextScope||!privatePeer||session?.peer?.startsWith('group:')||
                 (session.permission!=='ask'&&session.permission!=='full')||session.signal?.aborted||ctx.signal.aborted)
                return denied('scope_mismatch','仅限在已绑定的私聊会话中为当前人格生成通话链接。');
              if(!canInvite())return denied('busy','配置正在更新，请稍后再试。');
              const res=await host.invite(session.signal);
              if(!res.ok)return denied(res.reason,({
                disabled:'聊天邀请尚未开启。',closed:'通话服务或本次请求已结束。',ending:'通话服务正在停止。',
                busy:'通话服务正在使用，请稍后再试。',mismatch:'绑定人格无法核对。',failed:'未能生成通话邀请，请检查直连配置。'
              })[res.reason]);
              if(session.signal?.aborted||ctx.signal.aborted)return denied('closed','本次请求已结束。');
              return {content:{ok:true,url:res.url,token:res.token,kind:res.kind,expiresInSec:res.expiresInSec,
                note:'请只把 url 原样发给用户（一次性链接，5 分钟内有效；不要单独输出或保存 token 字段）。用户点击跳转后需手动点击开始通话才会接通并计费。'},
                receipt:{invited:true,kind:res.kind,expiresInSec:res.expiresInSec}};
            }catch{return denied('failed','未能生成通话邀请，请稍后再试。');}
          },
        });
      }
    }catch{await host.close();throw Error('通话邀请工具无法注册');}
    return {control:host,dispose:async()=>{try{disposeTool?.();}finally{await host.close();}},mode:'direct'};
  }
  if (configDesk) {
    const desk=new ManualDesk(configDesk,async(id,name)=>{
      const matches=(await ctx.personas.list()).filter(p=>p.id===id);
      return matches.length===1 && matches[0].name===name;
    },openWindowsPanel);
    return {control:desk,dispose:()=>desk.close(),mode:'manual'};
  }
  if (!binding) return null;
  const token = (await readFile(new URL('./data/control.token', import.meta.url),
    { encoding:'utf8', signal:ctx.signal })).trim();
  if (!/^[\x21-\x7e]{32,512}$/.test(token)) throw Error('令牌无效');
  const saved = await readFile(new URL('./data/control-state.json', import.meta.url),
    { encoding:'utf8', signal:ctx.signal }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '{}';
    });
  const config = await ctx.config.read('media.json') as {enabled?:boolean} | null;
  let media: Media | undefined;
  let persona: PersonaPlan | 'invalid' | undefined;
  if (config?.enabled===true) {
    const secret = (await readFile(new URL('./data/media.token', import.meta.url),
      {encoding:'utf8',signal:ctx.signal})).trim();
    if (secret===token) throw Error('请使用独立的媒体令牌');
    const voice=await voiceConfig(ctx,[token,secret]);
    if (voice && voice!=='invalid') {
      try {
        const profile=parsePersona(await ctx.config.read('persona.json'),binding);
        if (profile) persona=new PersonaPlan(ctx,binding,profile);
      } catch {
        ctx.signal.throwIfAborted();
        persona='invalid';
      }
    }
    media=new Media(mediaOptions(config, secret, binding.port),binding.selfId,binding.peerId,undefined,voice);
  }
  const control = new CallControl(binding, token, ctx.signal, {
    media,persona,
    validateBinding: async () => {
      const [sessions, personas] = await Promise.all([ctx.sessions.list(), ctx.personas.list()]);
      return sessions.some(s => s.id === binding.sessionId) && personas.some(p => p.id === binding.personaId);
    },
    persist: pending => ctx.config.save('control-state.json', pending ?? {}),
  }, restorePending(JSON.parse(saved)));
  let timer: NodeJS.Timeout|undefined,stopped=false;
  const tick=async()=>{
    if(stopped||ctx.signal.aborted)return;
    await control.poll();
    const phase=control.status().phase;
    if(!stopped&&!ctx.signal.aborted&&phase!=='locked')timer=setTimeout(tick,phase==='offline'?3000:650);
  };
  timer=setTimeout(tick,0);
  return {control,mode:'call',dispose:()=>{stopped=true;clearTimeout(timer);media?.close();}};
}

async function readAction(req: IncomingMessage) {
  if (req.headers['x-whale-call'] !== 'control' || req.headers['content-type'] !== 'application/json') return null;
  const chunks: Buffer[] = [];
  let size = 0;
  // Returning early from the default iterator destroys the host HTTP relay
  // before it can send the rejection. Discard the rest without buffering it.
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > 512) {req.resume();return null}
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const custom=input && Object.hasOwn(input,'delivery');
  if (!input || Object.keys(input).length !== (custom?3:2) || ![...actions,...audioActions,...deskActions,...directActions].includes(input.action) ||
      (custom && input.action!=='voiceStart' && input.action!=='voiceContext' && input.action!=='directStart') ||
      typeof input.revision !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.revision)) return null;
  return {action:input.action as Action|AudioAction|DeskAction|DirectAction,revision:input.revision as string,
    delivery:custom?delivery(input.delivery):undefined};
}

function isAudio(action:string):action is AudioAction { return audioActions.some(a=>a===action); }
function isDesk(action:string):action is DeskAction { return deskActions.some(a=>a===action); }
function isDirect(action:string):action is DirectAction { return directActions.some(a=>a===action); }
const enabled=(raw:unknown)=>!!raw&&typeof raw==='object'&&(raw as {enabled?:unknown}).enabled===true;
const emptyBody=(req:IncomingMessage)=>req.headers['transfer-encoding']===undefined&&
  (req.headers['content-length']===undefined||req.headers['content-length']==='0');
async function readSetupBody(req:IncomingMessage,signal:AbortSignal){
  const chunks:Buffer[]=[];let size=0;
  const abort=()=>{req.destroy();};
  signal.addEventListener('abort',abort,{once:true});
  try{
    if(signal.aborted){abort();return undefined;}
    for await(const chunk of req.iterator({destroyOnReturn:false})){
      size+=chunk.length;
      if(size>65536){chunk.fill(0);req.resume();return undefined;}
      chunks.push(chunk);
    }
    const data=Buffer.concat(chunks);
    try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data)) as unknown;}
    finally{data.fill(0);}
  }finally{signal.removeEventListener('abort',abort);for(const chunk of chunks)chunk.fill(0);}
}

export async function apply(ctx: Context) {
  const [template,icon] = await Promise.all([
    readFile(new URL('./page.html', import.meta.url), { encoding:'utf8', signal:ctx.signal }),
    readFile(new URL('./web-call/icon-192.png', import.meta.url), { signal:ctx.signal }),
  ]);
  const html = template.replace('{{whaleIcon}}',icon.toString('base64'));
  const base = '/plugins/whale-call/';
  let busy = false;
  let control:Control|null=null;
  let activeMode:'none'|'direct'|'manual'|'call'|'locked'='none';
  const modeTitle=()=>activeMode==='direct'?'鲸语 · 直连语音通话':'鲸语 · 通话设置';
  let loaded:Loaded|null=null,otherMode:SetupState['otherMode']=null,scopeKnown=false;
  let setupRevision=randomUUID(),setupBusy=false,stopping=false;
  const lifetime=new AbortController();
  let reloadTask:Promise<void>|undefined,setupTask:Promise<void>|undefined,shutdownTask:Promise<void>|undefined;
  const inactive: View = { phase:'disabled', actions:[], revision:'', message:'尚未启用。请选择浏览器直连、普通 QQ 手动接听或独立通话桥，再重新加载插件。' };
  const closeCurrent=async()=>{
    const old=loaded;loaded=null;control=null;
    if(old)await old.dispose();
  };
  const reload=()=>{
    const task=(async()=>{
      try{
        scopeKnown=false;
        await closeCurrent();
        ctx.signal.throwIfAborted();
        if(stopping)return;
        const [rawCall,rawDesk,rawDirect]=await Promise.all([ctx.config.read('call.json'),
          ctx.config.read('manual.json'),ctx.config.read('direct.json')]);
        otherMode=enabled(rawCall)?'call':enabled(rawDesk)?'manual':null;
        scopeKnown=true;
        if([rawCall,rawDesk,rawDirect].filter(enabled).length>=2)throw Error();
        const next=await start(ctx,rawCall,rawDesk,rawDirect,()=>!setupBusy&&!stopping);
        if(stopping||ctx.signal.aborted){await next?.dispose();return;}
        loaded=next;control=next?.control??null;activeMode=next?.mode??'none';
        inactive.phase='disabled';
        inactive.message='尚未启用。可在鲸语通话设置中配置浏览器直连，或使用其他 QQ 通话模式。';
      }catch{
        if(stopping||ctx.signal.aborted)return;
        activeMode='locked';inactive.phase='locked';
        inactive.message='请只启用一种通话模式，并核对通话设置。';
      }
    })();
    reloadTask=task;
    return task.finally(()=>{if(reloadTask===task)reloadTask=undefined;});
  };
  // One lifecycle registration owns every subsequent controller, including
  // those created by the setup endpoint after a successful save.
  const shutdown=()=>{
    if(shutdownTask)return shutdownTask;
    stopping=true;lifetime.abort();
    return shutdownTask=(async()=>{
      await setupTask?.catch(()=>{});await reloadTask?.catch(()=>{});await closeCurrent();
    })();
  };
  ctx.effect(()=>{
    const abort=()=>{void shutdown().catch(()=>{});};
    ctx.signal.addEventListener('abort',abort,{once:true});
    if(ctx.signal.aborted)abort();
    return async()=>{ctx.signal.removeEventListener('abort',abort);await shutdown();};
  });
  await reload();
  ctx.signal.throwIfAborted();
  const isControlBusy=()=>control instanceof DirectHost&&
    !['idle','failed','mismatch'].includes(control.status().direct.phase);
  const setupState=(saving=false):SetupState=>({revision:setupRevision,
    busy:(!saving&&setupBusy)||isControlBusy(),otherMode});
  ctx.web.api(base+'setup-view',async(req,res)=>{
    if(req.method!=='POST')return send(res,405,{error:'仅允许 POST。'});
    if(req.headers['x-whale-call']!=='control'||!emptyBody(req)){
      req.resume();return send(res,400,{error:'配置查询格式无效。'});}
    // Do not expose a mixed snapshot while two separate host config files
    // and the credential files are being switched.
    await setupTask?.catch(()=>{});
    if(stopping||!scopeKnown)return send(res,503,{error:'暂时无法核对通话模式。'});
    try{send(res,200,await readSetupView(ctx,dataDir,setupState()));}
    catch{send(res,503,{error:'暂时无法读取配置，请核对本机文件权限。'});}
  });
  ctx.web.api(base+'setup-save',async(req,res,{signal})=>{
    if(req.method!=='POST')return send(res,405,{error:'仅允许 POST。'});
    if(req.headers['x-whale-call']!=='control'||req.headers['content-type']!=='application/json'){
      req.resume();return send(res,400,{error:'配置请求格式无效。'});
    }
    if(setupBusy){req.resume();return send(res,409,{error:'配置正在保存，请刷新后再试。'});}
    if(stopping||!scopeKnown){req.resume();return send(res,503,{error:'暂时无法核对通话模式。'});}
    if(otherMode!==null){req.resume();return send(res,409,{ok:false,error:'当前已启用其他 QQ 通话模式，请先停用后再配置直连。'});}
    if(isControlBusy()){req.resume();return send(res,409,{ok:false,error:'请先停止直连服务，再修改配置。'});}
    setupBusy=true;
    const task=(async()=>{
      try{
        const input=await readSetupBody(req,AbortSignal.any([signal,ctx.signal,lifetime.signal])).catch(()=>undefined);
        if(input===undefined)return send(res,400,{error:'配置请求格式无效。'});
        if(signal.aborted||ctx.signal.aborted||stopping)return;
        const saved=await saveSetup(ctx,dataDir,input,setupState(true));
        if(!saved.ok)return send(res,saved.status,{ok:false,error:saved.error});
        await reload();setupRevision=randomUUID();
        if(!stopping&&!ctx.signal.aborted&&scopeKnown){
          const setup=await readSetupView(ctx,dataDir,setupState(true));
          send(res,200,{ok:true,state:control?.status()??inactive,setup});
        }else if(!stopping&&!ctx.signal.aborted)send(res,503,{error:'配置已保存，请重新加载后核对通话模式。'});
      }catch{if(!stopping&&!ctx.signal.aborted)send(res,503,{error:'未能更新通话配置，请刷新核对。'});}
    })();
    setupTask=task;
    try{await task;}finally{if(setupTask===task)setupTask=undefined;setupBusy=false;}
  });
  ctx.web.api(base + 'state', (req, res) => {
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0)!==0)
      return send(res,400,{error:'查询状态无需提交数据。'});
    send(res, 200, control?.status() ?? inactive);
  });
  ctx.web.api(base + 'action', async (req, res, { signal }) => {
    if(setupBusy||stopping)return send(res,409,{error:'配置正在更新，请稍后再试。'});
    if (!control) return send(res, 409, inactive);
    const input = await readAction(req).catch(() => null);
    if (!input) return send(res, 400, { error: '操作格式无效。' });
    if (signal.aborted || ctx.signal.aborted) return;
    if(setupBusy||stopping||!control)return send(res,409,{error:'配置状态已变化，请刷新。'});
    if(control instanceof DirectHost){
      const accepted=isDirect(input.action)&&control.act(input.action,input.revision,input.delivery);
      return send(res,accepted?200:409,control.status());
    }
    if (control instanceof ManualDesk) {
      const accepted=isDesk(input.action) && control.act(input.action,input.revision);
      return send(res,accepted?200:409,control.status());
    }
    if (isDesk(input.action)||isDirect(input.action)) return send(res,409,control.status());
    const result = isAudio(input.action)
      ? await control.audioAction(input.action, input.revision, signal,input.delivery)
      : await control.act(input.action, input.revision, signal);
    if (!signal.aborted) send(res, result.attempted ? 200 : 409, result.view);
  });
  // Pairing is the only endpoint returning a temporary bearer. Never combine
  // it with state/action or accept body parameters, including chunked bodies.
  ctx.web.api(base + 'direct-pairing',(req,res)=>{
    if(req.method!=='POST')return send(res,405,{error:'仅允许 POST。'});
    if(req.headers['x-whale-call']!=='control'||req.headers['transfer-encoding']!==undefined||
       (req.headers['content-length']!==undefined&&req.headers['content-length']!=='0'))
      return send(res,400,{error:'配对请求格式无效。'});
    if(setupBusy||stopping||!(control instanceof DirectHost))return send(res,409,{error:'直连服务未就绪。'});
    const pair=control.pairing();
    return pair?send(res,200,pair):send(res,409,{error:'直连服务未就绪。'});
  });
  ctx.web.page(base + 'settings', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  }, { title: modeTitle(), settings: true });

  ctx.web.api(base + 'diagnose', async (req, res, { signal }) => {
    if(setupBusy||stopping)return send(res,409,{error:'配置正在更新，请稍后再试。'});
    if (control instanceof DirectHost) return send(res,409,{error:'直连语音无需 QQ 或虚拟线路检查。'});
    if (control instanceof ManualDesk) return send(res,409,{error:'本机手动模式请在小窗核对线路。'});
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
      return send(res, 400, { error: '检查无需提交数据。' });
    }
    if (busy) return send(res, 409, { error: '检查正在进行，请稍后再试。' });
    busy = true;
    const active = AbortSignal.any([signal, ctx.signal]);
    try {
      const report = await diagnose(active);
      if (!active.aborted) send(res, 200, report);
    } catch {
      if (!active.aborted) send(res, 503, { error: '未能完成检查，请核对 Windows x64 和设备查询权限。' });
    } finally {
      busy = false;
    }
  });
}
