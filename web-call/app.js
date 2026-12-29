/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
"use strict";

// One observation per 20ms captured frame. The noise floor is learned only
// outside speech/playback; no recording, signal features or text are stored.
class LocalVad{
  constructor(){this.floor=.006;this.reset();}
  reset(keepCommit=false){
    this.open=0;this.hot=0;this.quiet=0;this.talking=false;this.lastVoiceAt=null;
    if(!keepCommit)this.committed=false;
  }
  manual(){
    if(this.committed)return false;
    this.committed=true;this.talking=false;this.open=this.quiet=0;return true;
  }
  observe(input,now,{muted,playing,bargeIn,eotMs}){
    const level=Number.isFinite(input)?Math.max(0,Math.min(1,input)):0;
    const result={opened:false,interrupt:false,commit:false,endAt:null};
    if(muted){this.reset(true);return result;}
    const high=Math.max(.016,this.floor*3),keep=Math.max(.009,this.floor*1.8);
    if(playing){
      this.hot=bargeIn&&level>=Math.max(.032,this.floor*4,high*1.4)?this.hot+1:0;
      if(this.hot>=5){
        this.reset();this.talking=true;this.lastVoiceAt=now;
        result.interrupt=result.opened=true;
      }
      return result;
    }
    this.hot=0;
    if(!this.talking){
      if(level>=high){
        if(++this.open>=3){
          this.committed=false;this.talking=true;this.lastVoiceAt=now;this.quiet=0;result.opened=true;
        }
      }else{
        this.open=0;
        if(level<keep)this.floor=Math.max(.0015,Math.min(.06,this.floor+(level-this.floor)*.055));
      }
      return result;
    }
    if(level>=keep){this.lastVoiceAt=now;this.quiet=0;}
    else{
      this.quiet++;
      if(this.quiet>=3)result.endAt=this.lastVoiceAt;
      if(this.quiet*20>= (eotMs||450)){
        this.talking=false;this.open=0;
        if(eotMs){this.committed=true;result.commit=true;}
      }
    }
    return result;
  }
}

const validPairing=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/.test(value);
function fragmentPairing(fragment){
  const params=new URLSearchParams(fragment.replace(/^#/,''));
  const values=params.getAll('token');
  return values.length===1&&[...params.keys()].length===1&&validPairing(values[0])?values[0]:'';
}
function parsePairing(value,origin){
  if(typeof value!=='string'||value.length>2048)return '';
  const text=value.trim();
  if(validPairing(text))return text;
  if(text.startsWith('#'))return fragmentPairing(text);
  try{
    const url=new URL(text);
    // Never forward a pairing token from another site's link to this origin.
    if(url.origin!==origin||url.pathname!=='/'||url.search||url.username||url.password)return '';
    return fragmentPairing(url.hash);
  }catch{return '';}
}

// Wall-clock deadline also handles mobile browsers which suspend timers in
// the background: on foreground, an already expired call is stopped first.
class HiddenDeadline{
  constructor(expire,now=()=>Date.now(),schedule=(fn,ms)=>setTimeout(fn,ms),cancel=id=>clearTimeout(id)){
    this.expire=expire;this.now=now;this.schedule=schedule;this.cancel=cancel;this.since=null;this.timer=null;this.enabled=true;
  }
  setEnabled(enabled){
    this.enabled=Boolean(enabled);
    if(!this.enabled)this.reset();
  }
  reset(){
    if(this.timer!==null)this.cancel(this.timer);
    this.since=this.timer=null;
  }
  check(){
    if(!this.enabled||this.since===null)return;
    const left=15000-(this.now()-this.since);
    if(left<=0){this.reset();this.expire();}
    else this.timer=this.schedule(()=>this.check(),left);
  }
  update(hidden,active){
    if(!this.enabled||!active){this.reset();return;}
    if(hidden){
      if(this.since===null){this.since=this.now();this.check();}
    }else if(this.since!==null&&this.now()-this.since>=15000){
      this.reset();this.expire();
    }else this.reset();
  }
}

if(typeof window!=='undefined')(()=>{
  // Strip the fragment before any connection/media request. Pairing stays in
  // this page's memory only (the optional password field is cleared on use).
  let token=fragmentPairing(location.hash);
  history.replaceState(null,'','/');
  const loopback=['127.0.0.1','localhost','[::1]','::1'].includes(location.hostname);
  const securePage=loopback||location.protocol==='https:';
  if(!securePage)token='';
  let canPair=validPairing(token);
  const $=id=>document.getElementById(id);
  const scheme=window.matchMedia('(prefers-color-scheme: dark)');
  const theme=$('theme');
  function paint(dark){
    $('whaleCall').dataset.theme=dark?'night':'day';
    $('themeColor').content=dark?'#0e1832':'#edf6ff';
    theme.title=dark?'切换到日间模式':'切换到夜间模式';
    theme.setAttribute('aria-label',theme.title);
  }
  const followTheme=()=>paint(scheme.matches);
  followTheme();
  scheme.addEventListener?.('change',followTheme);
  theme.addEventListener('click',()=>{
    scheme.removeEventListener?.('change',followTheme);
    paint($('whaleCall').dataset.theme!=='night');
  });
  const ui={orb:$('orb'),persona:$('persona'),state:$('state'),hint:$('hint'),clock:$('clock'),
    level:$('level'),start:$('start'),hangup:$('hangup'),mute:$('mute'),interrupt:$('interrupt'),
    commit:$('commit'),eot:$('eot'),barge:$('barge'),keepBg:$('keepBg'),summary:$('summary'),
    pairForm:$('pairForm'),pairCode:$('pairCode'),pairSubmit:$('pairSubmit'),
    buffer:$('buffer'),bufferState:$('bufferState'),protocol:$('protocol'),timings:$('timings')};
  ui.protocol.textContent=loopback?'本机直连':securePage?'远程 · HTTPS 加密':'远程 · 未加密';
  ui.protocol.parentElement.dataset.remote=String(!loopback&&securePage);
  if(window.matchMedia('(max-width: 440px)').matches)ui.timings.open=false;
  const timing={rtt:null,connect:null,commitAck:null,asrPacket:null,firstAudio:null,clearMs:null};
  const zero=new ArrayBuffer(640),vad=new LocalVad();
  let socket=null,authReady=false,pairing=null,pingAt=null,maxSeconds=120;
  let phase='pairing',media=null,operation=0,callActive=false,ending=false,muted=false;
  let callBegan=null,startSent=null,speechEndAt=null,asrAt=null,commitAt=null,packetMeasured=false;
  let currentTurn=0,minTurn=0,playing=false,serverSpeaking=false,replyPending=false,clearAt=null,clearRequest=0;
  let finishTimer=null,wakeLock=null,wakePending=false,localEndReason=null;
  const hidden=new HiddenDeadline(()=>{
    if(callActive||phase==='connecting')hangup('网页在后台超过 15 秒，已自动挂断');
  });
  const stateNames={pairing:'正在配对',ready:'等待开始',preparing:'准备麦克风',connecting:'连接语音服务',
    listening:'正在听',speaking:'正在回答',ending:'正在结束',ended:'通话已结束',offline:'未连接'};
  const reasons={user:'已手动结束',limit:'已到时间上限',idle:'连接闲置超时',closed:'本机服务已关闭',
    timeout:'语音服务等待超时',auth:'授权验证失败',busy:'已有网页正在使用',network:'连接已中断',
    disconnect:'连接已中断',permission:'服务权限不足',rate:'服务限流',speaker:'声音不可用',
    service:'语音服务异常',server:'语音服务异常',protocol:'通话协议异常',backlog:'音频积压',persona:'无法核对通话人格或历史授权',
    request:'服务请求无效',stopped:'通话已停止'};
  const safeMs=n=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=-120000&&n<=120000;
  function showTiming(name,value){
    if(value!==null&&!safeMs(value))return;
    timing[name]=value;$(name).textContent=value===null?'—':value+' ms';
  }
  function updateMetrics(metrics,final=false){
    if(!metrics||typeof metrics!=='object')return;
    for(const [name,key] of [['connect','connectMs'],['commitAck','lastCommitAckMs'],['asrPacket','lastAsrToPacketMs']]){
      if(safeMs(metrics[key]))showTiming(name,metrics[key]);
    }
    if(final){
      const count=k=>Number.isSafeInteger(metrics[k])&&metrics[k]>=0?metrics[k]:'—';
      ui.summary.textContent='本次上行 '+count('uploadedFrames')+' 帧 · 丢帧 '+count('droppedFrames')+
        ' · 提交 '+count('commitSentCount')+' 次 · 打断 '+count('interruptions')+' 次';
    }
  }
  function refresh(){
    const busy=['pairing','preparing','connecting','listening','speaking','ending'].includes(phase);
    ui.start.disabled=!canPair||busy;
    ui.pairForm.hidden=!securePage||canPair;
    ui.pairSubmit.disabled=phase==='pairing';
    ui.hangup.disabled=!(callActive||['preparing','connecting'].includes(phase))||ending;
    ui.mute.disabled=ui.interrupt.disabled=!callActive||ending;
    ui.commit.disabled=!callActive||ending||muted||vad.committed;
    $('muteLabel').textContent=muted?'取消静音':'静音';
    ui.mute.setAttribute('aria-pressed',String(muted));
    ui.state.textContent=stateNames[phase]??stateNames.offline;
    ui.orb.dataset.state=phase;
  }
  function state(next,hint){
    phase=next;ui.hint.textContent=hint;refresh();
  }
  function json(message,s=socket){
    if(!s||s.readyState!==WebSocket.OPEN)return false;
    try{s.send(JSON.stringify(message));return true;}catch{return false;}
  }
  const eotMode=()=>ui.eot.value==='server'?'server':'client';
  const eotMs=()=>eotMode()==='server'?0:Number(ui.eot.value);
  function config(){if(authReady)json({type:'config',eotMode:eotMode(),bargeIn:ui.barge.checked,keepBackgroundCall:Boolean(ui.keepBg.checked)});}
  function profile(){
    const prebufferMs=Number(ui.buffer.value);
    ui.bufferState.textContent='当前 '+prebufferMs+' ms';
    ui.bufferState.className='sr-only';
    media?.playout?.port.postMessage({type:'profile',prebufferMs});
  }
  function releaseWake(){
    const lock=wakeLock;wakeLock=null;
    if(lock&&!lock.released)try{void Promise.resolve(lock.release()).catch(()=>{});}catch{}
  }
  async function holdWake(){
    if(!callActive||document.hidden||wakeLock||wakePending||!navigator.wakeLock?.request)return;
    const run=operation;wakePending=true;let abandoned=false;
    try{
      const lock=await navigator.wakeLock.request('screen');
      if(operation!==run||!callActive||document.hidden){abandoned=true;await lock.release();return;}
      wakeLock=lock;
      lock.addEventListener('release',()=>{if(wakeLock===lock)wakeLock=null;},{once:true});
    }catch{/* Optional on older mobile browsers or low battery. */}
    finally{
      wakePending=false;
      if((operation!==run||abandoned)&&callActive&&!document.hidden)void holdWake();
    }
  }
  function resumeAudio(owner=media){
    if(owner&&media===owner&&callActive&&!document.hidden&&
       ['suspended','interrupted'].includes(owner.context.state)){
      try{void Promise.resolve(owner.context.resume()).catch(()=>{});}catch{}
    }
  }
  function visibility(){
    hidden.update(document.hidden,callActive||phase==='connecting');
    if(document.hidden)releaseWake();
    else if(callActive){resumeAudio();void holdWake();}
  }
  function releaseMedia(){
    window.whaleFace?.stop();
    hidden.reset();releaseWake();
    const old=media;media=null;
    if(old){
      old.viseme?.clear();
      old.context.onstatechange=null;
      old.stream?.getTracks().forEach(track=>track.stop());
      for(const node of [old.source,old.capture,old.playout])try{node?.disconnect();}catch{}
      if(old.context.state!=='closed')void old.context.close().catch(()=>{});
    }
    ui.level.value=0;playing=serverSpeaking=replyPending=false;
  }
  function stopSocket(s=socket){
    if(!s)return;
    if(s===socket){socket=null;authReady=false;pairing=null;pingAt=null;}
    try{s.close();}catch{}
  }
  function ended(message,closed,metrics){
    operation++;callActive=false;ending=false;
    clearTimeout(finishTimer);finishTimer=null;
    releaseMedia();vad.reset();updateMetrics(metrics,true);
    if(!metrics)ui.summary.textContent='未收到服务摘要；已保留本机测得的时延。';
    ui.level.value=0;callBegan=null;ui.clock.textContent='00:00';
    stopSocket();
    state('ended',(localEndReason??message)+(closed===true?' · 云端关闭已确认':closed===false?' · 云端关闭未确认':'')+'。可再次开始。');
    localEndReason=null;
  }
  function clearLocal(turn,source){
    if(turn<minTurn)return;
    window.whaleFace?.stop();
    minTurn=turn;currentTurn=Math.max(currentTurn,turn);playing=serverSpeaking=replyPending=false;
    media?.viseme?.clear(turn);
    clearAt=performance.now();const requestId=++clearRequest;
    if(media?.playout)media.playout.port.postMessage({type:'clear',turnId:turn,requestId});
    else showTiming('clearMs',null);
    if(callActive)state('listening',source==='barge_in'?'已让出话轮，继续说。':'旧回复已停止，继续说。');
  }
  function interrupt(source){
    if(!callActive||ending)return;
    // Clear on the local audio clock immediately, never wait for round trips.
    clearLocal(Math.min(0xffffffff,Math.max(currentTurn,minTurn)+1),source);
    json({type:'interrupt',source});
  }
  function commit(manual=false){
    if(!callActive||muted||ending)return;
    if(manual&&!vad.manual())return;
    if(!json({type:'commit'}))return;
    commitAt=performance.now();showTiming('commitAck',null);
    if(vad.lastVoiceAt!==null)speechEndAt=vad.lastVoiceAt;
    refresh();
  }
  function captured(message,owner){
    if(media!==owner||!callActive||ending||socket?.readyState!==WebSocket.OPEN||
       message?.type!=='capture'||!(message.pcm instanceof ArrayBuffer)||message.pcm.byteLength!==640)return;
    if(socket.bufferedAmount>65536)return;
    const rms=Number.isFinite(message.rms)?Math.max(0,Math.min(1,message.rms)):0;
    ui.level.value=muted?0:Math.min(1,rms*4);
    const observed=vad.observe(rms,performance.now(),{muted,playing:replyPending,
      bargeIn:ui.barge.checked&&playing,eotMs:eotMs()});
    if(observed.opened){
      speechEndAt=asrAt=null;packetMeasured=false;
      for(const name of ['commitAck','asrPacket','firstAudio'])showTiming(name,null);
      refresh();
    }
    if(observed.interrupt)interrupt('barge_in');
    if(observed.endAt!==null)speechEndAt=observed.endAt;
    // No microphone bytes or VAD decisions leave the page while muted.
    // Send digital silence to retain the continuous provider clock.
    try{
      socket.send(muted?zero:message.pcm);
    }catch{return;}
    if(observed.commit)commit();
  }
  function played(message,owner){
    if(media!==owner||!callActive||ending||!message)return;
    if(message.type==='cleared'){
      if(message.requestId===clearRequest&&clearAt!==null)showTiming('clearMs',Math.round(performance.now()-clearAt));
      return;
    }
    if(message.type==='jitter'){
      if([40,80,120].includes(message.prebufferMs)){
        ui.bufferState.textContent='网络波动，缓冲已自动增至 '+message.prebufferMs+' ms';
        ui.bufferState.className='';
      }
      return;
    }
    if(message.turnId<minTurn||message.turnId!==currentTurn)return;
    if(message.type==='playhead'||message.type==='playhead_pause'){
      owner.viseme?.clock(message);return;
    }
    if(message.type==='first_audio'){
      playing=true;
      window.whaleFace?.start(owner.playout,owner.viseme?{live:owner.viseme}:undefined);
      if(speechEndAt!==null)showTiming('firstAudio',Math.round(performance.now()-speechEndAt));
      state('speaking','听得到声音时，可以直接插话。');
    }else if(message.type==='drained'){
      if(owner.viseme)owner.viseme.finish(message.turnId);
      else window.whaleFace?.stop();
      playing=replyPending=false;
      if(!serverSpeaking){
        if(message.turnId>0)json({type:'played',turnId:message.turnId});
        state('listening','回复已播完，轮到你说。');
      }
    }else if(message.type==='overflow'){hangup('本机播放缓冲已满');}
  }
  function incomingAudio(buffer){
    if(!callActive||ending||!media?.playout||buffer.byteLength<6||(buffer.byteLength-4)%2)return;
    const owner=media;
    const turnId=new DataView(buffer).getUint32(0,true);
    if(turnId<minTurn||turnId<currentTurn)return;
    if(turnId>currentTurn){window.whaleFace?.stop();owner.viseme?.begin(turnId);}
    currentTurn=turnId;
    if(!packetMeasured&&asrAt!==null){
      packetMeasured=true;showTiming('asrPacket',Math.round(performance.now()-asrAt));
    }
    const pcm=buffer.slice(4);
    // Forward the downlink first. The incremental articulation estimator
    // receives its own short-lived copy, never the microphone or text.
    const visual=owner.viseme?pcm.slice(0):null;
    owner.playout.port.postMessage({type:'audio',turnId,pcm},[pcm]);
    if(visual&&media===owner)owner.viseme.enqueue(turnId,visual);
  }
  function providerEvent(message){
    const turn=message.turnId;
    if(!Number.isInteger(turn)||turn<0||turn>0xffffffff)return;
    updateMetrics(message.metrics);
    if(message.kind==='ready'&&phase==='connecting'){
      callActive=true;currentTurn=turn;minTurn=turn;
      if(timing.connect===null&&startSent!==null)showTiming('connect',Math.round(performance.now()-startSent));
      state('listening','可以说话啦，静音时只发送无声帧。');
      visibility();
      return;
    }
    if(!callActive||ending||turn<minTurn)return;
    switch(message.kind){
      case 'tool':
        if(message.toolState==='running')ui.hint.textContent='正在协调 WhaleLife 后台任务。';
        else if(!playing&&!serverSpeaking&&message.toolState==='completed')ui.hint.textContent='后台状态已返回，等待语音回复。';
        else if(!playing&&!serverSpeaking&&message.toolState==='failed')ui.hint.textContent='后台任务未能完成。';
        break;
      case 'committed':
        if(!safeMs(message.metrics?.lastCommitAckMs)&&commitAt!==null)showTiming('commitAck',Math.round(performance.now()-commitAt));
        break;
      case 'asr_done':
        asrAt=performance.now();packetMeasured=false;
        if(speechEndAt===null&&vad.lastVoiceAt!==null)speechEndAt=vad.lastVoiceAt;
        break;
      case 'speaking':
        if(turn<currentTurn||(turn===currentTurn&&replyPending))return;
        window.whaleFace?.stop();
        media?.viseme?.begin(turn);
        currentTurn=turn;serverSpeaking=replyPending=true;playing=false;vad.reset();
        state('speaking','正在接收回复。');break;
      case 'listening':
        if(turn<currentTurn)return;
        serverSpeaking=false;
        if(turn===currentTurn&&media?.playout)media.playout.port.postMessage({type:'flush',turnId:turn});
        if(!replyPending)state('listening','正在听你说。');
        break;
      case 'clear':
        // A locally issued clear with the same generation already happened.
        if(turn>=currentTurn&&(turn>minTurn||replyPending))clearLocal(turn,message.source);
        break;
    }
    refresh();
  }
  function openSocket(){
    if(!securePage||!canPair)return Promise.reject(Error('pairing'));
    if(socket?.readyState===WebSocket.OPEN&&authReady)return Promise.resolve();
    if(pairing)return pairing;
    let s;
    try{s=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/ws');}
    catch{return Promise.reject(Error('connection'));}
    socket=s;authReady=false;s.binaryType='arraybuffer';
    pairing=new Promise((resolve,reject)=>{
      const deadline=setTimeout(()=>{reject(Error('pairing'));stopSocket(s);},5000);
      s.addEventListener('open',()=>{if(socket===s)json({type:'auth',token},s);});
      s.addEventListener('error',()=>{clearTimeout(deadline);reject(Error('connection'));});
      s.addEventListener('close',()=>{
        clearTimeout(deadline);reject(Error('connection'));
        if(socket!==s)return;
        socket=null;pairing=null;authReady=false;pingAt=null;
        if(callActive||ending||phase==='connecting'||phase==='preparing')ended('连接已中断',false);
        else state('offline','本机连接已断开。可点击开始重新配对。');
      });
      s.addEventListener('message',event=>{
        if(socket!==s)return;
        if(event.data instanceof ArrayBuffer){incomingAudio(event.data);return;}
        let msg;try{msg=JSON.parse(event.data);}catch{return;}
        if(!msg||typeof msg!=='object')return;
        if(msg.type==='ready'&&!authReady){
          authReady=true;clearTimeout(deadline);pairing=null;
          if(typeof msg.personaName==='string'&&msg.personaName.length<=80){
            ui.persona.textContent=msg.personaName;document.title=msg.personaName+' · 鲸语通话';
          }
          if(Number.isInteger(msg.maxSeconds)&&msg.maxSeconds>=10&&msg.maxSeconds<=600)maxSeconds=msg.maxSeconds;
          if(typeof msg.bargeIn==='boolean')ui.barge.checked=msg.bargeIn;
          if(typeof msg.keepBackgroundCall==='boolean'){ui.keepBg.checked=msg.keepBackgroundCall;hidden.setEnabled(!ui.keepBg.checked);}
          if(phase==='pairing'||phase==='offline'){ui.eot.value=msg.eotMode==='client'?'450':'server';state('ready','配对成功，随时可以开始聊天。');}
          pingAt=performance.now();json({type:'ping'},s);
          resolve();return;
        }
        if(msg.type==='error'){
          clearTimeout(deadline);reject(Error('connection'));
          if(!callActive){
            if(msg.reason==='auth'){token='';canPair=false;}
            operation++;releaseMedia();stopSocket(s);state('offline',(reasons[msg.reason]??'连接失败')+'。请核对电脑小窗。');
          }
          return;
        }
        if(!authReady)return;
        if(msg.type==='pong'&&pingAt!==null){showTiming('rtt',Math.round(performance.now()-pingAt));pingAt=null;}
        else if(msg.type==='event')providerEvent(msg);
        else if(msg.type==='ended')ended(reasons[msg.reason]??'通话已结束',typeof msg.closed==='boolean'?msg.closed:null,msg.metrics);
      });
    });
    return pairing;
  }
  async function prepareAudio(run){
    const AudioCtor=window.AudioContext||window.webkitAudioContext;
    if(!AudioCtor)throw Error();
    let context;
    try{context=new AudioCtor({latencyHint:'interactive'});}catch{context=new AudioCtor();}
    const owner={context,stream:null,source:null,capture:null,playout:null,
      viseme:window.WhaleViseme?.LiveTrack?new window.WhaleViseme.LiveTrack():null};media=owner;
    try{
      // Both calls are initiated directly by the user's start button.
      const resume=context.resume().then(()=>true,()=>false);
      const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,
        autoGainControl:true,channelCount:1},video:false});
      if(media!==owner||operation!==run){stream.getTracks().forEach(t=>t.stop());throw Error();}
      owner.stream=stream;
      if(!await resume)throw Error();
      await context.audioWorklet.addModule('/worklet.js');
      if(media!==owner||operation!==run)throw Error();
      owner.source=context.createMediaStreamSource(stream);
      owner.capture=new AudioWorkletNode(context,'whale-capture',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1]});
      owner.playout=new AudioWorkletNode(context,'whale-playback',{numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[1]});
      owner.capture.port.onmessage=e=>captured(e.data,owner);owner.playout.port.onmessage=e=>played(e.data,owner);
      owner.context.onstatechange=()=>resumeAudio(owner);
      profile();
      owner.source.connect(owner.capture);owner.capture.connect(context.destination);owner.playout.connect(context.destination);
    }catch(error){if(media===owner)releaseMedia();throw error;}
  }
  async function startCall(){
    if(!canPair||ui.start.disabled||callActive||ending)return;
    const run=++operation;
    localEndReason=null;
    muted=false;vad.reset();currentTurn=minTurn=0;playing=serverSpeaking=replyPending=false;
    speechEndAt=asrAt=commitAt=clearAt=null;packetMeasured=false;
    for(const key of Object.keys(timing))if(key!=='rtt')showTiming(key,null);
    ui.summary.textContent='通话中，本机仅显示统计。';
    state('preparing','请允许浏览器使用麦克风。');
    try{
      await Promise.all([prepareAudio(run),openSocket()]);
      if(operation!==run||!authReady||!media)return;
      startSent=callBegan=performance.now();
      state('connecting','正在与已授权的语音服务建立会话。');
      if(!json({type:'start',eotMode:eotMode(),bargeIn:ui.barge.checked,keepBackgroundCall:Boolean(ui.keepBg.checked)}))throw Error();
      visibility();
    }catch{
      if(operation!==run)return;
      operation++;releaseMedia();stopSocket();callBegan=null;
      state('offline','未能连接或取得麦克风权限。请核对本机小窗后重试。');
    }
  }
  function hangup(hint='正在关闭语音会话'){
    if(ending)return;
    if(hint!=='正在关闭语音会话')localEndReason=hint;
    const wasStarted=callActive||phase==='connecting';
    operation++;callActive=false;ending=true;releaseMedia();
    state('ending',hint+'…');
    if(wasStarted&&json({type:'stop'})){
      finishTimer=setTimeout(()=>ended('已停止本机音频',false),3500);
    }else ended('已取消',wasStarted?false:null);
  }
  ui.start.addEventListener('click',()=>{void startCall();});
  ui.hangup.addEventListener('click',()=>hangup());
  ui.mute.addEventListener('click',()=>{muted=!muted;vad.reset(true);if(muted)ui.level.value=0;refresh();});
  ui.interrupt.addEventListener('click',()=>interrupt('manual'));
  ui.commit.addEventListener('click',()=>commit(true));
  ui.eot.addEventListener('change',config);ui.barge.addEventListener('change',config);
  ui.keepBg.addEventListener('change',()=>{hidden.setEnabled(!ui.keepBg.checked);visibility();config();});
  ui.buffer.addEventListener('change',profile);
  function pair(){
    if(!securePage||phase==='pairing'||callActive||ending)return;
    const candidate=parsePairing(ui.pairCode.value,location.origin);
    ui.pairCode.value='';
    if(!candidate){state('offline','配对码无效，或链接不是此网页对应的地址。');return;}
    token=candidate;canPair=true;
    state('pairing','正在与电脑上的服务配对。');
    void openSocket().catch(()=>{if(phase==='pairing')state('offline','连接失败，请核对电脑小窗。');});
  }
  ui.pairSubmit.addEventListener('click',pair);
  ui.pairCode.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();pair();}});
  setInterval(()=>{
    if(authReady&&socket?.readyState===WebSocket.OPEN){
      if(pingAt===null||performance.now()-pingAt>8000){pingAt=performance.now();json({type:'ping'});}
    }
  },4000);
  setInterval(()=>{
    if(callBegan!==null){
      const left=Math.max(0,Math.ceil(maxSeconds-(performance.now()-callBegan)/1000));
      ui.clock.textContent=String(Math.floor(left/60)).padStart(2,'0')+':'+String(left%60).padStart(2,'0');
    }
  },250);
  const unload=()=>{if(socket?.readyState===WebSocket.OPEN)json({type:'stop'});operation++;releaseMedia();stopSocket();};
  window.addEventListener('hashchange',()=>{
    const next=fragmentPairing(location.hash);
    history.replaceState(null,'','/');
    if(!securePage||!next||callActive||ending||phase==='pairing')return;
    stopSocket();token=next;canPair=true;
    state('pairing','正在与电脑上的服务配对。');
    void openSocket().catch(()=>{if(phase==='pairing')state('offline','连接失败，请核对电脑小窗。');});
  });
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('pagehide',unload);window.addEventListener('beforeunload',unload);
  if(canPair){state('pairing','正在与本机小窗配对。');void openSocket().catch(()=>{if(phase==='pairing')state('offline','配对失败。请从本机小窗重新打开或点击开始。');});}
  else state('offline',securePage?'使用电脑小窗里的配对码连接。':'远程通话必须使用 HTTPS。');
})();
