/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import {join} from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { Media, checkRoutes } from '../src/media.ts';
import { bytes, format, frameMs, probeFrame, rmsDb } from '../src/pcm.ts';

const python=join(process.env.WHALECALL_TOOLS_ROOT??fileURLToPath(new URL('../',import.meta.url)),
  '.artifacts','field','venv','Scripts','python.exe');
const lines={receiveLine:'CABLE-A',sendLine:'CABLE-B'};

export function cables(devices) {
  function pick(letter,direction) {
    const side=direction==='input'?'Output':'Input';
    const name='CABLE-'+letter+' '+side+' (VB-Audio Cable '+letter+')';
    const id='pa:'+Buffer.from(JSON.stringify(['Windows WASAPI',name])).toString('base64url');
    const matches=devices.filter(d=>d.id===id);
    const d=matches[0];
    if (matches.length!==1 || d.hostApi!=='Windows WASAPI' || d.backend!=='portaudio' ||
        d.name!==name || d.direction!==direction || d.sampleRate!==48000 || !(d.channels>=1)) {
      throw Error('缺少唯一且格式匹配的设备 '+name);
    }
    return id;
  }
  const route=(rx,tx)=>({backend:'portaudio',python,...format,frameMs,maxQueueMs:100,
    inputDevice:pick(rx,'input'),outputDevice:pick(tx,'output')});
  const bridge=route('A','B'), peer=route('B','A');
  if (!checkRoutes(bridge,lines)) throw Error('媒体线路校验失败');
  return {bridge,peer};
}

// Independently re-enumerate just before opening. Never fall back to a default device.
const verify=String.raw`
import sounddevice as sd
h=next(h for h in sd.query_hostapis() if h['name']=='Windows WASAPI')
for letter in 'AB':
 for side,check in [('Input',sd.check_output_settings),('Output',sd.check_input_settings)]:
  name='CABLE-'+letter+' '+side+' (VB-Audio Cable '+letter+')'
  ids=[i for i in h['devices'] if sd.query_devices(i)['name']==name]
  if len(ids)!=1 or ids[0] in (h['default_input_device'],h['default_output_device']):
   raise ValueError('Unexpected device or default assignment')
  check(device=ids[0],channels=1,samplerate=48000,dtype='int16')
`;

export function assessWindow(frames,expected) {
  const levels=frames.map(f=>f.db);
  const peak=Math.max(-90,...levels);
  const loud=frames.filter(f=>f.db>=-48);
  return {ok:frames.length>=22 && (expected ? loud.length>=12 && peak > -40 : peak < -60),
    frames:frames.length,peakDb:peak,signalFrames:loud.length,firstMs:loud[0]?.ms??null};
}

// The AEC must not mistake double talk for the same sweep played back into the mic.
export function receiveProbe(i) {
  const pcm=Buffer.alloc(bytes);
  for(let j=0;j<pcm.length/2;j++){
    const t=(i*pcm.length/2+j)/format.sampleRate;
    const fade=Math.max(0,Math.min(1,t/.025,(.4-t)/.025));
    pcm.writeInt16LE(Math.round(3000*fade*Math.sin(2*Math.PI*(1930*t-650*t*t))),j*2);
  }
  return pcm;
}

// Fixed, local prompts only. The selected phrase never comes from the caller.
const phrases={
  test:'鲸语测试。一，二。',
  first:'喂，听见啦。你可以在我说话的时候插一句，试试我能不能停下来。',
  next:'好呀，我在听。你接着说吧。',
};

export async function speechTestFrames(which='test') {
  if(!Object.hasOwn(phrases,which))throw Error('未知测试短句');
  const rate=which==='test'?48000:24000;
  const command=String.raw`$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Speech
$voice=[System.Speech.Synthesis.SpeechSynthesizer]::new()
$buffer=[IO.MemoryStream]::new()
try {
 $voice.SelectVoice('Microsoft Huihui Desktop')
 $format=[System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(${rate}, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
 $voice.SetOutputToAudioStream($buffer,$format)
 $voice.Speak('${phrases[which]}')
 $voice.SetOutputToNull()
 $buffer.WriteTo([Console]::OpenStandardOutput())
}finally{$buffer.Dispose();$voice.Dispose()}`;
  const {stdout:pcm}=await promisify(execFile)(process.env.SystemRoot+'\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],
    {encoding:'buffer',windowsHide:true,timeout:8000,maxBuffer:600000});
  if(pcm.length%2 || pcm.length<bytes*20 || pcm.length>bytes*300) throw Error('本机测试语音长度异常');
  let peak=0;
  for(let i=0;i<pcm.length;i+=2) peak=Math.max(peak,Math.abs(pcm.readInt16LE(i)));
  if(peak<1000) throw Error('本机测试语音无效');
  const output=Buffer.alloc(Math.ceil(pcm.length/bytes)*bytes);
  const gain=Math.min(2,9000/peak);
  for(let i=0;i<pcm.length;i+=2) output.writeInt16LE(Math.round(gain*pcm.readInt16LE(i)),i);
  if(which!=='test') {
    let first=0,last=pcm.length;
    while(first<last && Math.abs(output.readInt16LE(first))<80)first+=2;
    while(last>first && Math.abs(output.readInt16LE(last-2))<80)last-=2;
    return output.subarray(Math.max(0,first-960),last+1920);
  }
  return Array.from({length:output.length/bytes},(_,i)=>output.subarray(i*bytes,(i+1)*bytes));
}

async function speakOnce(media,frames,status,clock) {
  const start=clock.now();
  for(let i=0;i<frames.length;i++){
    const remaining=start+i*frameMs-clock.now();
    if(remaining>0) await clock.wait(remaining);
    const timeout=clock.now()+150;
    status();
    while(!media.write(frames[i])) {
      if(clock.now()>=timeout) throw Error('语音发声端持续阻塞');
      await clock.wait(5);
      status();
    }
  }
  const until=clock.now()+900;
  while(clock.now()<until && status().played<frames.length) await clock.wait(20);
  const s=status();
  if(s.sent!==frames.length || s.played!==frames.length) throw Error('语音回执不完整');
}

// For a single manually answered test call. The user confirms the peer and
// routing outside the program. These counters cannot establish remote delivery.
export async function manualProbe(media,raw,clean,clock={now:()=>performance.now(),wait},speech) {
  const status=()=>{
    const s=media.status();
    if(s.phase!=='ready' || s.gaps!==0) throw Error('音频中断，停止测试');
    return s;
  };
  const end=clock.now()+15000;
  while(clock.now()<end) {
    const state=status();
    if(state.sent!==0 || state.played!==0) throw Error('测试需要全新的空闲音频会话');
    const a=assessWindow(raw,true), b=assessWindow(clean,true);
    if(a.ok && b.ok) {
      if(speech) {
        await clock.wait(1350);
        await speakOnce(media,speech,status,clock);
      } else for(const target of [20,40]){
        if(target===40) await clock.wait(450);
        status();
        if(!media.testTone()) throw Error('发声端不可用');
        const until=clock.now()+1600;
        while(clock.now()<until && status().played<target) await clock.wait(20);
        const s=status();
        if(s.sent!==target || s.played!==target || s.testing) throw Error('播放回执不完整');
      }
      const {received,sent,played,gaps,playbackP95Ms}=status();
      return {receivedSignalMs:b.signalFrames*frameMs,rawPeakDb:a.peakDb,
        cleanPeakDb:b.peakDb,received,sent,played,gaps,playbackP95Ms};
    }
    await clock.wait(50);
  }
  throw Error('A 线未收到足够的持续信号，未发声。请核对手机麦克风、QQ 扬声器和通话状态');
}

export async function exercise(createDaemon,createAudioBackend,routes,options={}) {
  const {manual=false,signal,speech,conversation}=options;
  if(conversation && (!manual || !signal || speech))throw Error('通话实测需单独确认');
  const token=randomBytes(32).toString('hex');
  const account={platform:'onebot',selfId:'10000001'};
  const call={id:'lab:0:probe',kind:'direct',state:'connected',muted:false,direction:'incoming',targetId:'10000002'};
  const control=Object.assign(new EventEmitter(),{caps:{},notices:[],calls:new Map([[call.id,call]]),
    start:async()=>{},stop:async()=>{}});
  const audio=createAudioBackend(routes.bridge);
  const daemon=await createDaemon({host:'127.0.0.1',port:0,token,account,audio:routes.bridge},{control,audio});
  const peer=manual?null:createAudioBackend(routes.peer);
  let media,failed=false,serial=0,start=0,stalls=0,maxWait=0;
  const a=[],b=[],raw=[];
  const sample=(list,pcm)=>{
    if (manual && list.length>=50) list.shift();
    if (list.length<120) list.push({ms:Math.round(performance.now()-start),db:rmsDb(pcm)});
  };
  const stop=()=>{
    if (!conversation || !media?.status().voice?.active) media?.close();
  };
  signal?.addEventListener('abort',stop,{once:true});
  audio.on('audio',f=>sample(raw,f.data));
  audio.on('error',()=>{failed=true});
  peer?.on('error',()=>{failed=true});
  peer?.on('audio',f=>sample(b,f.data));
  async function test(name,rx,tx) {
    a.length=b.length=raw.length=0;
    start=performance.now();
    let previous=start-frameMs;
    for(let i=0;i<(rx||tx?20:0);i++){
      const due=Math.max(previous+frameMs/2,start+i*frameMs);
      if(performance.now()<due) await wait(due-performance.now());
      const queued=performance.now();
      if (tx) {
        const pcm=probeFrame(i);
        while(!media.write(pcm)) {
          if(media.status().phase!=='ready' || performance.now()-queued>100) throw Error('发声端持续阻塞');
          await wait(2);
        }
        const elapsed=performance.now()-queued;
        if(elapsed>=2) stalls++;
        maxWait=Math.max(maxWait,Math.round(elapsed));
      }
      previous=performance.now();
      if (rx) await peer.write(receiveProbe(i),'test-'+(++serial));
    }
    await wait(Math.max(0,start+750-performance.now()));
    const A=assessWindow(raw,rx),afterAEC=assessWindow(a,rx),B=assessWindow(b,tx);
    console.log(name,JSON.stringify({A,afterAEC,B}));
    if (failed || media.status().phase!=='ready' || !A.ok || !B.ok) throw Error('虚拟线信号或隔离不符合预期');
    if (!afterAEC.ok) throw Error('回声处理后信号不符合预期');
  }
  try {
    const {port}=await daemon.start();
    media=new Media({...lines,token,port},account.selfId,call.targetId,
      conversation?undefined:pcm=>sample(a,pcm),conversation?.model);
    await peer?.start();
    signal?.throwIfAborted();
    media.sync({boot:'lab',call:'probe',direction:'incoming'});
    const until=performance.now()+8000;
    while(media.status().phase==='checking' && performance.now()<until) await wait(25);
    if (media.status().phase!=='ready') throw Error('本机媒体服务未收到第一帧 '+media.status().phase);
    if(conversation)return await conversation.run(media,signal);
    await wait(200);
    if(manual){
      raw.length=a.length=0;
      start=performance.now();
      console.log(speech?'请对手机说一句话，然后停下来听测试语音。':'请对着手机正常说话。15 秒内若检测到持续声音，将向 B 发两声轻提示音。');
      signal?.throwIfAborted();
      const result=await manualProbe(media,raw,a,undefined,speech);
      if(failed) throw Error('设备错误，请重新核对线路');
      console.log('仅本机测量，手机是否听到需人工确认',JSON.stringify(result));
      return;
    }
    await test('静音基线',false,false);
    await test('只发 A',true,false);
    await test('只发 B',false,true);
    await test('同时收发',true,true);
    const {received,sent,played,gaps,playbackP95Ms}=media.status();
    console.log('本机帧与播放回执',JSON.stringify({received,sent,played,gaps,playbackP95Ms,stalls,maxWait}));
    if (sent!==40 || played!==40 || gaps!==0) throw Error('播放回执或连续性异常');
  } finally {
    signal?.removeEventListener('abort',stop);
    media?.close();
    await Promise.allSettled([peer?.stop(),daemon.stop()]);
  }
}

export async function checkCables() {
  const path=process.env.WHALECALL_MEDIA_MODULE;
  if (!path || process.platform!=='win32')throw Error('在 Windows 上指定已核实的 WHALECALL_MEDIA_MODULE。');
  const module=pathToFileURL(path);
  const {createAudioBackend}=await import(new URL('./audio/index.mjs',module));
  const source=createAudioBackend({backend:'portaudio',python});
  const routes=cables(await source.listDevices());
  await promisify(execFile)(python,['-I','-c',verify],{windowsHide:true,timeout:8000})
    .catch(()=>{throw Error('请核对 A/B 的默认设备分配与 48 kHz 单声道支持。')});
  return {module,createAudioBackend,routes};
}

async function main() {
  const mode=process.argv[2];
  if (!['--check','--test-ab','--manual-call'].includes(mode))
    throw Error('请选择 --check、--test-ab 或 --manual-call。');
  if(mode==='--manual-call' && process.argv[3]!=='--confirmed-test-peer')
    throw Error('仅限手动接通并确认测试对象、A/B 路由后使用。');
  const {module,createAudioBackend,routes}=await checkCables();
  console.log('A/B 已通过设备、方向及 48 kHz 单声道检查。');
  if(mode==='--test-ab' || mode==='--manual-call'){
    const {createDaemon}=await import(module);
    const panel=mode==='--manual-call' && process.argv[4]==='--panel';
    const abort=new AbortController();
    const stop=()=>abort.abort();
    if(panel) {
      process.stdin.once('data',stop);
      process.stdin.once('end',stop);
    }
    try {
      const speech=panel && process.argv[5]==='--speech'?await speechTestFrames():undefined;
      abort.signal.throwIfAborted();
      await exercise(createDaemon,createAudioBackend,routes,{manual:mode==='--manual-call',signal:abort.signal,speech});
    } finally {
      if(panel) process.stdin.destroy();
    }
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main().catch(error=>{console.error('未通过',error.message);process.exitCode=1});
}
