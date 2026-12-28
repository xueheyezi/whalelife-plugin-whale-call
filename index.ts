/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from 'whalelife';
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

function send(res: ServerResponse, status: number, body: unknown) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function voiceConfig(ctx:Context, tokens:string[]):Promise<SeedOptions|'invalid'|undefined> {
  try {
    const config=await ctx.config.read('realtime.json') as {enabled?:boolean}|null;
    if (config?.enabled!==true) return;
    const key=(await readFile(new URL('./data/realtime.key',import.meta.url),
      {encoding:'utf8',signal:ctx.signal})).trim();
    if (tokens.includes(key)) return 'invalid';
    return seedOptions(config,key);
  } catch {
    ctx.signal.throwIfAborted();
    return 'invalid';
  }
}

async function start(ctx: Context): Promise<CallControl | ManualDesk | null> {
  const [rawCall,rawDesk]=await Promise.all([ctx.config.read('call.json'),ctx.config.read('manual.json')]);
  const binding = parseBinding(rawCall ?? {});
  const configDesk=manualOptions(rawDesk);
  if (configDesk) {
    // Resolve the conflict before inspecting bridge tokens or starting either mode.
    if (binding) throw Error('两种通话模式不能同时启用');
    const desk=new ManualDesk(configDesk,async(id,name)=>{
      const matches=(await ctx.personas.list()).filter(p=>p.id===id);
      return matches.length===1 && matches[0].name===name;
    },openWindowsPanel);
    ctx.effect(()=>{
      const close=()=>desk.close();
      ctx.signal.addEventListener('abort',close,{once:true});
      if (ctx.signal.aborted) close();
      return ()=>{ctx.signal.removeEventListener('abort',close);return close()};
    });
    return desk;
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
  ctx.effect(() => {
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    const tick = async () => {
      if (stopped || ctx.signal.aborted) return;
      await control.poll();
      const phase = control.status().phase;
      if (!stopped && !ctx.signal.aborted && phase !== 'locked') {
        timer = setTimeout(tick, phase === 'offline' ? 3000 : 650);
      }
    };
    timer = setTimeout(tick, 0);
    return () => { stopped = true; clearTimeout(timer); media?.close(); };
  });
  return control;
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
  if (!input || Object.keys(input).length !== (custom?3:2) || ![...actions,...audioActions,...deskActions].includes(input.action) ||
      (custom && input.action!=='voiceStart' && input.action!=='voiceContext') ||
      typeof input.revision !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.revision)) return null;
  return {action:input.action as Action|AudioAction|DeskAction,revision:input.revision as string,
    delivery:custom?delivery(input.delivery):undefined};
}

function isAudio(action:string):action is AudioAction { return audioActions.some(a=>a===action); }
function isDesk(action:string):action is DeskAction { return deskActions.some(a=>a===action); }

export async function apply(ctx: Context) {
  const [template,icon] = await Promise.all([
    readFile(new URL('./page.html', import.meta.url), { encoding:'utf8', signal:ctx.signal }),
    readFile(new URL('./web-call/icon-192.png', import.meta.url), { signal:ctx.signal }),
  ]);
  const html = template.replace('{{whaleIcon}}',icon.toString('base64'));
  const base = '/plugins/whale-call/';
  let busy = false;
  let control: CallControl | ManualDesk | null = null;
  const inactive: View = { phase:'disabled', actions:[], revision:'', message:'尚未启用。请配置普通 QQ 手动接听或独立通话桥，再重新加载插件。' };
  try { control = await start(ctx); }
  catch {
    ctx.signal.throwIfAborted();
    inactive.phase = 'locked';
    inactive.message = '请只启用一种通话模式，并核对本机配置后重新加载。';
  }
  ctx.web.api(base + 'state', (req, res) => {
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0)!==0)
      return send(res,400,{error:'查询状态无需提交数据。'});
    send(res, 200, control?.status() ?? inactive);
  });
  ctx.web.api(base + 'action', async (req, res, { signal }) => {
    if (!control) return send(res, 409, inactive);
    const input = await readAction(req).catch(() => null);
    if (!input) return send(res, 400, { error: '操作格式无效。' });
    if (signal.aborted || ctx.signal.aborted) return;
    if (control instanceof ManualDesk) {
      const accepted=isDesk(input.action) && control.act(input.action,input.revision);
      return send(res,accepted?200:409,control.status());
    }
    if (isDesk(input.action)) return send(res,409,control.status());
    const result = isAudio(input.action)
      ? await control.audioAction(input.action, input.revision, signal,input.delivery)
      : await control.act(input.action, input.revision, signal);
    if (!signal.aborted) send(res, result.attempted ? 200 : 409, result.view);
  });
  ctx.web.page(base + 'settings', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  }, { title: '鲸语 · QQ 通话', settings: true });

  ctx.web.api(base + 'diagnose', async (req, res, { signal }) => {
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
