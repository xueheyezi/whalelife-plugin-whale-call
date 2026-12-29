/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type {Context} from 'whalelife';
import {constants} from 'node:fs';
import {lstat,realpath,mkdir,open,rename,unlink} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {defaults,delivery} from './delivery.ts';
import {seedOptions,validKey,webSearchConfig,parseCustomVoices,type WebSearchConfig} from './seed.ts';
import {parseDirectConfig,parsePersonaProfiles,type DirectConfig,type PersonaProfile} from './direct-persona.ts';

export const VOICE_PRESETS=[
  {id:'zh_female_vv_jupiter_bigtts',tone:'vivi',label:'Vivi 2.0 · 灵动女声（支持唱歌）'},
  {id:'zh_female_xiaohe_jupiter_bigtts',tone:'xiaohe',label:'小何 2.0 · 甜美女声（支持唱歌）'},
  {id:'zh_male_yunzhou_jupiter_bigtts',tone:'yunzhou',label:'云舟 2.0 · 沉稳男声（支持唱歌）'},
  {id:'zh_male_xiaotian_jupiter_bigtts',tone:'xiaotian',label:'小天 2.0 · 清爽男声（支持唱歌）'},
] as const;
export type SetupState={revision:string;busy:boolean;otherMode:'call'|'manual'|null};
type Row=Record<string,unknown>;
type SecretName='realtime.key'|'websearch.key';
type Secret={raw:string;key:string}|undefined;
const invalid=()=>Error('配置无效');
const plain=(value:unknown):value is Row=>!!value&&typeof value==='object'&&!Array.isArray(value)&&
  (Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);
const own=(row:Row,key:string)=>Object.hasOwn(row,key);
const missing=(error:unknown)=>typeof error==='object'&&error!==null&&'code' in error&&error.code==='ENOENT';
const samePath=(a:string,b:string)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;

// Only two fixed filenames are eligible. Refuse directory/file reparse
// points and hard-linked keys; compare the open file to its checked path.
// Never follow a key supplied through the settings request.
async function directory(dataDir:string,create=false){
  const dir=resolve(dataDir);
  if(!samePath(await realpath(dirname(dir)),dirname(dir)))throw invalid();
  if(create)await mkdir(dir,{recursive:true});
  const stat=await lstat(dir).catch(error=>{if(missing(error))return undefined;throw error;});
  if(!stat)return undefined;
  if(!stat.isDirectory()||stat.isSymbolicLink()||!samePath(await realpath(dir),dir))throw invalid();
  return dir;
}
async function keyStat(dir:string,name:SecretName){
  const path=join(dir,name);
  const stat=await lstat(path).catch(error=>{if(missing(error))return undefined;throw error;});
  if(stat&&(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>4096||
     !samePath(await realpath(path),path)))throw invalid();
  return stat;
}
async function inspect(dataDir:string,name:SecretName):Promise<Secret>{
  const dir=await directory(dataDir);
  if(!dir)return;
  const stat=await keyStat(dir,name);
  if(!stat)return;
  const handle=await open(join(dir,name),constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));
  try{
    const opened=await handle.stat(),current=await keyStat(dir,name);
    if(!current||!opened.isFile()||opened.nlink!==1||opened.size>4096||
       opened.dev!==stat.dev||opened.ino!==stat.ino||opened.dev!==current.dev||opened.ino!==current.ino)throw invalid();
    // Bounded read even if the file changes after fstat.
    const bytes=Buffer.alloc(4097);
    try{
      let bytesRead=0;
      while(bytesRead<bytes.length){
        const part=await handle.read(bytes,bytesRead,bytes.length-bytesRead,bytesRead);
        if(!part.bytesRead)break;
        bytesRead+=part.bytesRead;
      }
      if(bytesRead>4096)throw invalid();
      const raw=bytes.toString('utf8',0,bytesRead);
      return {raw,key:raw.trim()};
    }finally{bytes.fill(0);}
  }finally{await handle.close();}
}
export async function readSecret(dataDir:string,name:SecretName):Promise<string|undefined>{
  return (await inspect(dataDir,name))?.key;
}
async function replaceSecret(dataDir:string,name:SecretName,raw:string|undefined){
  const dir=await directory(dataDir,raw!==undefined);
  if(!dir)return;
  await keyStat(dir,name);
  const target=join(dir,name);
  if(raw===undefined){
    await unlink(target).catch(error=>{if(!missing(error))throw error;});return;
  }
  const temp=join(dir,'.'+name+'-'+randomUUID()+'.tmp');
  const handle=await open(temp,'wx',0o600);
  let moved=false;
  try{
    try{await handle.writeFile(raw,{encoding:'utf8'});await handle.sync();}
    finally{await handle.close();}
    if(await directory(dataDir)!==dir)throw invalid();
    await keyStat(dir,name);
    await rename(temp,target);moved=true;
  }finally{
    if(!moved&&await directory(dataDir).catch(()=>undefined)===dir)
      await unlink(temp).catch(error=>{if(!missing(error))throw error;});
  }
}

const defaultVoice=VOICE_PRESETS[0].id;
const defaultSearch:WebSearchConfig={enabled:false,type:'web_custom_api'};
const id=(value:unknown)=>typeof value==='string'&&value.length<=128&&value===value.trim()&&
  !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value)?value:undefined;
const voiceId=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,96}$/.test(value);
const directKeys=['port','maxSeconds','style','background','expressiveness','recentPairs','rememberCalls','shareWithChat','eotMode','bargeIn','keepBackgroundCall','allowChatInvite','toolBridge'] as const;
function validatedDirect(row:Row,sessionId:string,personaId:string,matchName:string){
  const supplied=Object.fromEntries(directKeys.filter(k=>own(row,k)).map(k=>[k,row[k]]));
  const origin=row.publicOrigin;
  if(origin!==undefined&&typeof origin!=='string')throw invalid();
  // parseDirectConfig deliberately ignores disabled configurations; validate
  // optional fields even then using inert placeholders for missing binding.
  const parsed=parseDirectConfig({enabled:true,sessionId:sessionId||'setup-session',personaId:personaId||'setup-persona',
    matchName:matchName||'鲸语',...supplied,...(origin?{publicOrigin:origin}:{})});
  if(!parsed)throw invalid();
  return {...parsed,sessionId,personaId,matchName};
}
function defaultDirect():DirectConfig{return validatedDirect({},'','','');}
function safeProfiles(raw:unknown):Record<string,PersonaProfile>{
  try{return raw===undefined?Object.create(null):parsePersonaProfiles(raw);}
  catch{return Object.create(null);}
}
function safeVoices(raw:unknown){
  try{return raw===undefined?[]:parseCustomVoices(raw);}catch{return [];}
}
function directView(value:unknown){
  const row=plain(value)?value:{};
  let settings=defaultDirect();
  try{settings=validatedDirect(row,id(row.sessionId)??'',id(row.personaId)??'',
    typeof row.matchName==='string'?row.matchName:'');}catch{/* safe defaults */}
  return {...settings,enabled:row.enabled===true,publicOrigin:settings.publicOrigin??'',profiles:safeProfiles(row.profiles)};
}
function realtimeView(value:unknown){
  const row=plain(value)?value:{};
  let checkedDelivery={...defaults},search={...defaultSearch};
  try{if(row.delivery!==undefined)checkedDelivery=delivery(row.delivery);}catch{/* defaults */}
  try{if(row.webSearch!==undefined)search=webSearchConfig(row.webSearch);}catch{/* defaults */}
  return {enabled:row.enabled===true,voice:voiceId(row.voice)?row.voice:defaultVoice,
    ttsModel:row.ttsModel==='doubao-seed-tts-3.0'?row.ttsModel:'',delivery:checkedDelivery,
    strictAudit:row.strictAudit!==false,enableMusic:row.enableMusic===true,webSearch:search,customVoices:safeVoices(row.customVoices)};
}
function noSecret(value:unknown,keys:(string|undefined)[]){
  // Treat any valid credential echoed into an otherwise permitted setting
  // as invalid, rather than accidentally reflecting it in a view.
  const contains=(item:unknown,key:string):boolean=>typeof item==='string'?item.includes(key):
    !!item&&typeof item==='object'&&Object.entries(item).some(([field,child])=>field.includes(key)||contains(child,key));
  if(keys.some(key=>validKey(key)&&contains(value,key)))throw invalid();
}
export async function readSetupView(ctx:Context,dataDir:string,state:SetupState){
  if(state.otherMode!==null)return {available:false,...state};
  ctx.signal.throwIfAborted();
  const [direct,realtime,voice,search,personas,sessions]=await Promise.all([
    ctx.config.read('direct.json'),ctx.config.read('realtime.json'),
    inspect(dataDir,'realtime.key'),inspect(dataDir,'websearch.key'),
    ctx.personas.list(),ctx.sessions.list(),
  ]);
  const view={available:true,...state,
    personas:personas.map(({id,name})=>({id,name})),
    sessions:sessions.map(s=>({id:s.id,name:typeof s.name==='string'&&s.name.trim()?s.name.trim():s.id})),
    hasVoiceKey:voice!==undefined,hasWebSearchKey:search!==undefined,voicePresets:VOICE_PRESETS,
    direct:directView(direct),realtime:realtimeView(realtime)};
  noSecret(view,[voice?.key,search?.key]);
  ctx.signal.throwIfAborted();
  return view;
}

const allowed=['revision','enabled','personaId','sessionId','port','maxSeconds','publicOrigin','style','background',
  'recentPairs','rememberCalls','shareWithChat','eotMode','bargeIn','keepBackgroundCall','allowChatInvite','toolBridge','voice','ttsModel','delivery','enableMusic','expressiveness','strictAudit',
  'webSearch','voiceKey','clearVoiceKey','webSearchKey','clearWebSearchKey','customVoices','profiles'];
const denied=(status:400|409|503,error:string)=>({ok:false as const,status,error});
type Change={name:SecretName;prior:Secret;raw:string|undefined};
function selectKey(row:Row,field:'voiceKey'|'webSearchKey',clear:'clearVoiceKey'|'clearWebSearchKey',
  prior:Secret,name:SecretName){
  const value=row[field],remove=row[clear];
  if(remove!==undefined&&typeof remove!=='boolean'||value!==undefined&&typeof value!=='string'||
     remove===true&&!!value)throw invalid();
  if(remove===true)return {key:'',change:{name,prior,raw:undefined} as Change};
  if(value!==undefined&&value!==''){
    if(!validKey(value))throw invalid();
    return {key:value,change:{name,prior,raw:value} as Change};
  }
  return {key:prior?.key??'',change:undefined};
}

// Serialize the HTTP save in index.ts. Validate all fields and both fixed
// secret paths before any mutation. Restore earlier key/config writes if a
// later persistence step fails; there is no host multi-file transaction API.
export async function saveSetup(ctx:Context,dataDir:string,rawInput:unknown,state:SetupState){
  if(state.otherMode!==null)return denied(409,'当前已启用其他 QQ 通话模式，请先停用后再配置直连。');
  if(state.busy)return denied(409,'请先停止直连服务，再修改配置。');
  if(!plain(rawInput)||Object.keys(rawInput).some(k=>!allowed.includes(k)))
    return denied(400,'配置格式无效。');
  if(rawInput.revision!==state.revision)return denied(409,'配置状态已变化，请刷新后再保存。');
  const row=rawInput;
  let nextDirect:Row,nextRealtime:Row,changes:Change[],previousDirect:unknown,previousRealtime:unknown;
  try{
    ctx.signal.throwIfAborted();
    if(typeof row.enabled!=='boolean')throw invalid();
    const enabled=row.enabled,personaId=row.personaId===undefined?'':id(row.personaId),
      sessionId=row.sessionId===undefined?'':id(row.sessionId);
    if(personaId===undefined||sessionId===undefined)throw invalid();
    const voice=row.voice===undefined&&!enabled?defaultVoice:row.voice;
    if(!voiceId(voice))throw invalid();
    if(row.ttsModel!==undefined&&row.ttsModel!==''&&row.ttsModel!=='doubao-seed-tts-3.0')throw invalid();
    const chosen=row.delivery===undefined?{...defaults}:delivery(row.delivery);
    const enableMusic=row.enableMusic===undefined?false:row.enableMusic;
    const strictAudit=row.strictAudit===undefined?true:row.strictAudit;
    if(typeof strictAudit!=='boolean'||typeof enableMusic!=='boolean')throw invalid();
    const webSearch=row.webSearch===undefined?{...defaultSearch}:webSearchConfig(row.webSearch);
    if(row.webSearch!==undefined&&(!plain(row.webSearch)||!own(row.webSearch,'type')))throw invalid();
    const [voicePrior,searchPrior,oldDirect,oldRealtime]=await Promise.all([
      inspect(dataDir,'realtime.key'),inspect(dataDir,'websearch.key'),
      ctx.config.read('direct.json'),ctx.config.read('realtime.json')]);
    previousDirect=oldDirect;previousRealtime=oldRealtime;
    const customVoices=row.customVoices!==undefined?parseCustomVoices(row.customVoices):
      safeVoices(plain(oldRealtime)?oldRealtime.customVoices:undefined);
    const nextProfiles=row.profiles!==undefined?parsePersonaProfiles(row.profiles):
      safeProfiles(plain(oldDirect)?oldDirect.profiles:undefined);
    const v=selectKey(row,'voiceKey','clearVoiceKey',voicePrior,'realtime.key'),
      w=selectKey(row,'webSearchKey','clearWebSearchKey',searchPrior,'websearch.key');
    if(v.key&&v.key===w.key)throw invalid();
    let matchName='';
    if(enabled){
      const matches=(await ctx.personas.list()).filter(p=>p.id===personaId);
      if(matches.length!==1||!personaId||!sessionId||
         !(await ctx.sessions.list()).some(s=>s.id===sessionId))throw invalid();
      matchName=matches[0].name;
      if(typeof matchName!=='string'||!matchName)throw invalid();
    }else if(plain(oldDirect)&&oldDirect.personaId===personaId&&typeof oldDirect.matchName==='string'){
      matchName=directView(oldDirect).matchName;
    }
    const validated=validatedDirect(row,sessionId,personaId,matchName);
    if(enabled){
      nextProfiles[personaId]={voice,...(row.ttsModel==='doubao-seed-tts-3.0'?{ttsModel:row.ttsModel}:{}),
        expressiveness:validated.expressiveness,style:validated.style,background:validated.background,sessionId};
    }
    const profiles=parsePersonaProfiles(nextProfiles);
    nextDirect={enabled,...validated,...(Object.keys(profiles).length?{profiles}:{})};
    nextRealtime={enabled,provider:'seeduplex',voice,
      ...(row.ttsModel?{ttsModel:row.ttsModel}:{}),delivery:chosen,enableMusic,strictAudit,webSearch,
      ...(customVoices.length||row.customVoices!==undefined||(plain(oldRealtime)&&oldRealtime.customVoices!==undefined)?{customVoices}:{})};
    if(enabled){
      if(!parseDirectConfig(nextDirect))throw invalid();
      seedOptions(nextRealtime,v.key,webSearch.enabled?w.key:undefined);
    }
    noSecret([nextDirect,nextRealtime],[voicePrior?.key,searchPrior?.key,v.key,w.key]);
    changes=[v.change,w.change].filter((change):change is Change=>change!==undefined);
  }catch{return denied(400,'配置或密钥无效，请核对人格、会话、声音参数和独立密钥。');}
  const applied:Change[]=[];
  let attemptedRealtime=false,attemptedDirect=false;
  try{
    ctx.signal.throwIfAborted();
    await directory(dataDir,true);
    for(const change of changes){
      ctx.signal.throwIfAborted();
      if((await inspect(dataDir,change.name))?.raw!==change.prior?.raw)throw invalid();
      await replaceSecret(dataDir,change.name,change.raw);applied.push(change);
    }
    ctx.signal.throwIfAborted();
    attemptedRealtime=true;await ctx.config.save('realtime.json',nextRealtime);
    ctx.signal.throwIfAborted();
    attemptedDirect=true;await ctx.config.save('direct.json',nextDirect);
    ctx.signal.throwIfAborted();
    return {ok:true as const};
  }catch{
    if(attemptedDirect)try{await ctx.config.save('direct.json',previousDirect??{});}catch{/* no raw errors */}
    if(attemptedRealtime)try{await ctx.config.save('realtime.json',previousRealtime??{});}catch{/* no raw errors */}
    for(const change of applied.reverse())try{
      if((await inspect(dataDir,change.name))?.raw===change.raw)
        await replaceSecret(dataDir,change.name,change.prior?.raw);
    }catch{/* no raw errors and do not overwrite concurrent external changes */}
    return denied(503,'未能完整保存配置，请核对本机文件权限并刷新。');
  }
}
