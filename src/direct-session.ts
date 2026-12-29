/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import WebSocket from 'ws';
import {createSession,decodeAudio,disconnect,eventFailed,handshakeIssue,serviceIssue,type SeedOptions,type SeedTool} from './seed.ts';
import {excerpt,type Pair} from './persona.ts';

import {wireToolOutput} from './direct-tools.ts';
export type ToolCallItem={id:string;callId:string;name:string;arguments:string};
export type ToolCallResult={callId:string;output:string};
type Packet=Record<string,unknown>;
type Phase='idle'|'connecting'|'listening'|'responding'|'interrupting'|'stopped'|'failed';
export type DirectIssue=ReturnType<typeof handshakeIssue>|ReturnType<typeof serviceIssue>|
  'timeout'|'protocol'|'backlog';
export type InterruptSource='barge_in'|'manual'|'server';
export type DirectEvent={
  kind:'ready'|'committed'|'asr_started'|'asr_done'|'speaking'|'listening'|'clear'|'stopped'|'tool';
  toolState?:'running'|'completed'|'failed';
  turnId:number;
  source?:InterruptSource;
  issue?:DirectIssue;
};
export type DirectMetrics={
  connectMs:number|null; uploadedFrames:number; droppedFrames:number; receivedChunks:number;
  interruptions:number; commitSentCount:number; committedCount:number; lastCommitAckMs:number|null;
  lastAsrToPacketMs:number|null; lastCommitToAsrMs:number|null; lastCommitToPacketMs:number|null;
};
const emptyMetrics=():DirectMetrics=>({connectMs:null,uploadedFrames:0,droppedFrames:0,receivedChunks:0,
  interruptions:0,commitSentCount:0,committedCount:0,lastCommitAckMs:null,lastAsrToPacketMs:null,
  lastCommitToAsrMs:null,lastCommitToPacketMs:null});
export type DirectSessionOptions={
  model:SeedOptions;
  tools?:readonly SeedTool[];
  onToolCalls?:(calls:readonly ToolCallItem[],signal:AbortSignal)=>Promise<ToolCallResult[]>;
  instructions?:string;
  onEvent?:(event:DirectEvent)=>void;
  onAudio?:(turnId:number,pcm24k:Buffer)=>void|boolean;
  remember?:(pair:Pair)=>void;
};
type Reply={question:string;response:string};
type Draft={item:string;user?:string;turnId?:number;answer?:Reply&{text:string};
  audio?:Reply;signal:boolean;played:boolean};
type Turn=Reply & {id:number;trim:number;received:boolean;ambiguous?:boolean;
  asrAt?:number;commitAt?:number};
const id=(value:unknown)=>{
  if(value==null)return '';
  if(typeof value!=='string' || value.length>256)throw Error();
  return value;
};
const conflicts=(a:Reply,b:Reply)=>Boolean((a.question && b.question && a.question!==b.question) ||
  (a.response && b.response && a.response!==b.response));
const ms=(from:number,now:number)=>Math.round(now-from);
const gap=(from:number|undefined,now:number)=>from===undefined?null:ms(from,now);

// One instance, one provider session. The browser already uses PCM16k/24k;
// there is no playback queue, recording or resampler. A memory-enabled call
// keeps only one bounded draft until browser playback is positively confirmed.
export class DirectSession {
  private model:SeedOptions;
  private callAbort=new AbortController();
  private tools?:readonly SeedTool[];
  private onToolCalls?:DirectSessionOptions['onToolCalls'];
  private batches=0;
  private instructions?:string;
  private onEvent:NonNullable<DirectSessionOptions['onEvent']>;
  private onAudio:NonNullable<DirectSessionOptions['onAudio']>;
  private hasAudioSink:boolean;
  private rememberPair?:DirectSessionOptions['remember'];
  private draft?:Draft;
  private ws?:WebSocket;
  private phase:Phase='idle';
  private issue?:DirectIssue;
  private active=false;
  private timer?:NodeJS.Timeout;
  private shutdown=Promise.resolve(false);
  private startedAt=0;
  private serial=0;
  private turnId=0;
  private turn?:Turn;
  private canceling?:Reply;
  private retired=new Set<string>();
  private lastCommitAt?:number;
  private commitAt?:number;
  private awaitingCommit:number[]=[];
  private asrAt?:number;
  private asrItem='';
  private numbers=emptyMetrics();

  constructor(options:DirectSessionOptions){
    this.model=options.model;this.tools=options.tools;this.onToolCalls=options.onToolCalls;
    this.instructions=options.instructions;
    this.onEvent=options.onEvent??(()=>{});
    this.onAudio=options.onAudio??(()=>{});
    this.hasAudioSink=!!options.onAudio;
    this.rememberPair=options.remember;
  }
  metrics():DirectMetrics{return {...this.numbers};}
  status(){return {phase:this.phase,active:this.active,turnId:this.turnId,issue:this.issue,...this.metrics()};}

  private emit(kind:DirectEvent['kind'],extra:Pick<DirectEvent,'source'|'issue'|'toolState'>={}){
    this.onEvent({kind,turnId:this.turnId,...extra});
  }
  private arm(delay:number){
    clearTimeout(this.timer);this.timer=setTimeout(()=>this.stop('timeout'),delay);
    this.timer.unref();
  }
  start():boolean{
    if(this.phase!=='idle')return false;
    this.phase='connecting';this.active=true;this.startedAt=performance.now();
    try{
      const ws=this.ws=this.model.open();
      this.arm(8500);
      ws.on('error',()=>this.stop('network'));
      ws.on('close',()=>this.stop('network'));
      ws.once('unexpected-response',(_request,response)=>{
        this.stop(handshakeIssue(response.statusCode));response.destroy();
      });
      ws.on('open',()=>{
        if(!this.active)return;
        const instructions=this.instructions;this.instructions=undefined;
        this.send(createSession(this.model.voice,instructions,this.model.delivery,this.model.ttsModel,
          {strictAudit:this.model.strictAudit,enableMusic:this.model.enableMusic,webSearch:this.model.webSearch,tools:this.tools}));
      });
      ws.on('message',(raw,binary)=>{
        if(!this.active)return;
        try{
          if(binary)throw Error();
          const msg=JSON.parse(raw.toString());
          if(!msg || typeof msg!=='object' || Array.isArray(msg) || typeof msg.type!=='string')throw Error();
          this.receive(msg);
        }catch{this.stop('protocol');}
      });
    }catch{this.stop('network');}
    return this.active;
  }
  private send(msg:Packet):boolean{
    if(!this.active)return false;
    const ws=this.ws;
    if(!ws || ws.readyState!==WebSocket.OPEN){this.stop('network');return false;}
    try{ws.send(JSON.stringify({...msg,event_id:'event_'+(++this.serial)}));return true;}
    catch{this.stop('network');return false;}
  }
  sendAudio(pcm16k:Buffer):boolean{
    if(!this.active || this.phase==='connecting' || !Buffer.isBuffer(pcm16k) ||
       pcm16k.length<2 || pcm16k.length>6400 || pcm16k.length%2)return false;
    if(this.ws && this.ws.bufferedAmount>16384){this.numbers.droppedFrames++;return false;}
    if(!this.send({type:'input_audio_buffer.append',audio:pcm16k.toString('base64')}))return false;
    this.numbers.uploadedFrames++;return true;
  }
  commitInput():boolean{
    if(!this.active || this.phase==='connecting')return false;
    const now=performance.now();
    if(this.lastCommitAt!==undefined && now-this.lastCommitAt<200)return false;
    if(this.awaitingCommit.length>=8192){
      this.stop('backlog');return false;
    }
    this.lastCommitAt=this.commitAt=now;this.awaitingCommit.push(now);
    if(!this.send({type:'input_audio_buffer.commit'}))return false;
    this.numbers.commitSentCount++;return true;
  }
  private remember(reply:Reply,event=''){
    if(reply.question)this.retired.add('q:'+reply.question);
    if(reply.response)this.retired.add('r:'+reply.response);
    if(event)this.retired.add('e:'+event);
    if(this.retired.size>8192)this.stop('backlog');
  }
  private retire(){
    const turn=this.turn;this.turn=undefined;
    if(turn)this.remember(turn);
  }
  private nextTurn(){
    if(this.turnId>=0xffffffff){this.stop('backlog');return false;}
    this.turnId++;return true;
  }
  private beginDraft(item:string,failed:boolean){
    this.draft=undefined;
    if(!this.rememberPair||!item)return;
    const key='a:'+item;
    if(this.retired.has(key))return;
    this.retired.add(key);
    if(this.retired.size>8192){this.stop('backlog');return;}
    if(!failed&&this.phase==='listening'&&!this.turn)this.draft={item,signal:false,played:false};
  }
  private transcribed(item:string,value:unknown){
    const draft=this.draft;
    if(!draft)return;
    const text=excerpt(value);
    if(draft.item!==item||draft.user||draft.turnId!==undefined||!text){this.draft=undefined;return;}
    draft.user=text;
  }
  private answerText(msg:Packet){
    const draft=this.draft;
    if(!draft)return;
    const text=excerpt(msg.text),answer={question:id(msg.question_id),response:id(msg.response_id),text};
    if(!draft.user||draft.answer||!text||/[()（）]/u.test(text)||!answer.question||!answer.response||
       (draft.audio?(draft.audio.question!==answer.question||draft.audio.response!==answer.response):
        (this.retired.has('q:'+answer.question)||this.retired.has('r:'+answer.response)||
         (draft.turnId!==undefined&&(!this.turn||this.turn.id!==draft.turnId||conflicts(this.turn,answer)))))){
      this.draft=undefined;return;
    }
    draft.answer=answer;this.finishDraft();
  }
  private bindDraft(turn:Turn){
    const draft=this.draft;
    if(!draft)return;
    if(!draft.user||draft.turnId!==undefined||(draft.answer&&conflicts(draft.answer,turn))){
      this.draft=undefined;return;
    }
    draft.turnId=turn.id;
  }
  private completeDraft(turn:Turn,failed:boolean){
    const draft=this.draft;
    if(!draft)return;
    if(failed||draft.turnId!==turn.id||!draft.signal||!turn.question||!turn.response||
       (draft.answer&&(draft.answer.question!==turn.question||draft.answer.response!==turn.response))){
      this.draft=undefined;return;
    }
    draft.audio={question:turn.question,response:turn.response};
  }
  markPlayed(turnId:number):void{
    const draft=this.draft;
    if(!this.active||!draft||draft.turnId!==turnId)return;
    // A speculative acknowledgment while still generating cannot be held
    // until a later done event; only a matching completed generation counts.
    if(this.phase!=='listening'||!draft.audio||draft.played){this.draft=undefined;return;}
    draft.played=true;this.finishDraft();
  }
  private finishDraft(){
    const draft=this.draft;
    if(!draft?.user||!draft.audio||!draft.answer||!draft.played)return;
    this.draft=undefined;
    if(draft.audio.question!==draft.answer.question||draft.audio.response!==draft.answer.response)return;
    try{this.rememberPair?.({user:draft.user,assistant:draft.answer.text});}catch{/* Memory cannot break the call. */}
  }
  interrupt(source:InterruptSource):boolean{
    if(!this.active || this.phase==='connecting')return false;
    this.draft=undefined;
    if(this.phase==='interrupting'){
      if(source==='server'){
        clearTimeout(this.timer);this.canceling=undefined;this.phase='listening';this.emit('listening');
      }
      return false;
    }
    const generating=this.turn;
    if(generating && source!=='server')this.canceling={question:generating.question,response:generating.response};
    this.retire();
    if(!this.active || !this.nextTurn())return false;
    this.numbers.interruptions++;
    this.asrAt=undefined;this.asrItem='';
    this.emit('clear',{source});
    if(!this.active)return true;
    if(generating && source!=='server'){
      this.phase='interrupting';this.arm(2500);this.send({type:'response.cancel'});
    }else{this.phase='listening';this.emit('listening');}
    return true;
  }
  private toolItems(msg:Packet){
    if(eventFailed(msg)){this.stop(serviceIssue(msg));return;}
    if(!Array.isArray(msg.items))return;
    const items:ToolCallItem[]=[];
    const bounded=(s:unknown,n:number):s is string=>typeof s==='string'&&!!s.trim()&&s.length<=n&&!/[\p{Cc}\p{Cf}]/u.test(s);
    for(const row of msg.items){
      if(!row||typeof row!=='object'||!bounded(row.call_id,256)||!bounded(row.name,128)||
         (row.arguments!==undefined&&(typeof row.arguments!=='string'||row.arguments.length>8192))||
         (row.id!==undefined&&row.id!==null&&(typeof row.id!=='string'||row.id.length>256)))continue;
      const key='fc:'+row.call_id;if(this.retired.has(key))continue;
      if(this.retired.size>=8192){this.stop('backlog');return;}
      this.retired.add(key);items.push({id:row.id??'',callId:row.call_id,name:row.name,arguments:row.arguments??'{}'});
      if(items.length===4)break;
    }
    if(!items.length)return;
    const handler=this.onToolCalls;
    const run=handler&&this.batches<4;
    if(run){this.batches++;this.emit('tool',{toolState:'running'});}
    void (async()=>{
      let results:ToolCallResult[]=[];
      try{
        if(run&&this.active)results=await handler(items,this.callAbort.signal);
        if(!Array.isArray(results))results=[];
      }catch{/* Never echo thrown provider/host data. */}
      finally{if(run)this.batches--;}
      if(!this.active||this.callAbort.signal.aborted)return;
      let ok=true;
      const output=items.map(item=>{
        const matches=results.slice(0,4).filter(v=>v?.callId===item.callId);
        const status=wireToolOutput(matches.length===1?matches[0].output:undefined);
        if(!status.ok)ok=false;
        return {call_id:item.callId,role:'tool',content:[{type:'input_text',text:status.output}]};
      });
      if(this.send({type:'conversation.item.create',items:output}))this.emit('tool',{toolState:ok?'completed':'failed'});
    })().catch(()=>{if(this.active)this.stop('protocol');});
  }
  private receive(msg:Packet){
    if(eventFailed(msg))this.draft=undefined;
    if(msg.type==='error' || msg.type==='session.closed'){this.stop(serviceIssue(msg));return;}
    if(this.phase==='connecting'){
      if(msg.type!=='session.created')throw Error();
      if(eventFailed(msg)){this.stop(serviceIssue(msg));return;}
      clearTimeout(this.timer);this.numbers.connectMs=ms(this.startedAt,performance.now());
      this.phase='listening';this.emit('ready');return;
    }
    if(msg.type==='response.function_call_arguments.done'){this.toolItems(msg);return;}
    if(msg.type==='input_audio_buffer.committed'){
      if(eventFailed(msg)){this.stop(serviceIssue(msg));return;}
      this.numbers.committedCount++;
      this.numbers.lastCommitAckMs=gap(this.awaitingCommit.shift(),performance.now());
      this.emit('committed');return;
    }
    if(msg.type==='conversation.item.input_audio_transcription.started'){
      this.asrItem=id(msg.item_id);this.asrAt=undefined;
      this.beginDraft(this.asrItem,eventFailed(msg));
      if(this.active)this.emit('asr_started');return;
    }
    if(msg.type==='conversation.item.input_audio_transcription.completed'){
      const item=id(msg.item_id);
      this.transcribed(item,msg.transcript??msg.text);
      if(eventFailed(msg) || (this.asrItem && item!==this.asrItem))return;
      if(this.asrAt===undefined){
        this.asrAt=performance.now();this.numbers.lastCommitToAsrMs=gap(this.commitAt,this.asrAt);
        this.emit('asr_done');
      }
      return;
    }
    if(msg.type==='conversation.item.input_audio_transcription.failed'){
      this.draft=undefined;
      this.asrAt=undefined;this.asrItem='';return;
    }
    if(msg.type==='response.output_text.done'){
      this.answerText(msg);return;
    }
    if(msg.type==='response.canceled'){
      const event=id(msg.event_id),reply={question:id(msg.question_id),response:id(msg.response_id)};
      if(this.draft?.audio&&!conflicts(this.draft.audio,reply))this.draft=undefined;
      const expected=this.canceling??this.turn;
      if(this.retired.has('e:'+event) || !expected || conflicts(expected,reply))return;
      if(!this.canceling && (this.retired.has('r:'+reply.response) || this.retired.has('q:'+reply.question)))return;
      this.remember(reply,event);
      if(this.active)this.interrupt('server');
      return;
    }
    if(msg.type!=='response.output_audio.started' && msg.type!=='response.output_audio.delta' &&
       msg.type!=='response.output_audio.done')return;
    const question=id(msg.question_id),response=id(msg.response_id),reply={question,response};
    // IDs learned from a retired generation never become a fresh reply.
    // An ambiguous duplicate started event also seals anonymous late chunks.
    if(this.retired.has('r:'+response) || this.retired.has('q:'+question)){
      if(this.draft?.audio&&!conflicts(this.draft.audio,reply))this.draft=undefined;
      if(this.turn && msg.type==='response.output_audio.started'){
        this.turn.ambiguous=true;this.draft=undefined;
      }
      this.remember(reply);
      if(this.canceling && !conflicts(this.canceling,reply)){
        this.canceling.question||=question;this.canceling.response||=response;
      }
      return;
    }
    if(this.phase==='interrupting')return;
    if(msg.type==='response.output_audio.started'){
      if(eventFailed(msg)){this.stop(serviceIssue(msg));return;}
      if(this.turn){
        if(conflicts(this.turn,reply))this.interrupt('server');
        else if(this.draft?.turnId===this.turn.id)this.draft=undefined;
      }
      if(!this.active)return;
      if(!this.turn){
        if(!this.nextTurn())return;
        this.turn={...reply,id:this.turnId,trim:9600,received:false,asrAt:this.asrAt,commitAt:this.commitAt};
        this.bindDraft(this.turn);
        this.asrAt=undefined;this.asrItem='';
        this.commitAt=undefined;
        this.numbers.lastAsrToPacketMs=this.numbers.lastCommitToPacketMs=null;
        this.phase='responding';this.emit('speaking');
      }
    }
    const turn=this.turn;
    if(!turn || conflicts(turn,reply))return;
    if(turn.ambiguous){
      if(!(response && response===turn.response) && !(question && question===turn.question)){
        this.draft=undefined;return;
      }
      turn.ambiguous=false;
    }
    turn.response||=response;turn.question||=question;
    if(msg.type==='response.output_audio.delta'){
      if(!turn.question && !turn.response || eventFailed(msg))throw Error();
      const raw=decodeAudio(msg.delta);
      if(!raw.length || raw.length%2)throw Error();
      this.numbers.receivedChunks++;
      if(!turn.received){
        turn.received=true;const at=performance.now();
        this.numbers.lastAsrToPacketMs=gap(turn.asrAt,at);
        this.numbers.lastCommitToPacketMs=gap(turn.commitAt,at);
      }
      // Skip at most 200 ms of digital silence, never a quiet nonzero sample.
      let skip=0;
      while(skip<Math.min(turn.trim,raw.length) && raw.readInt16LE(skip)===0)skip+=2;
      turn.trim-=skip;
      if(skip<raw.length){
        turn.trim=0;const pcm=raw.subarray(skip),sent=this.onAudio(turn.id,pcm);
        if(this.draft?.turnId===turn.id){
          if(!this.hasAudioSink||sent===false)this.draft=undefined;
          else if(pcm.some(byte=>byte!==0))this.draft.signal=true;
        }
      }
    }else if(msg.type==='response.output_audio.done'){
      this.completeDraft(turn,eventFailed(msg));
      this.retire();
      if(this.active){this.phase='listening';this.emit('listening');}
    }
  }
  stop(issue?:DirectIssue):boolean{
    if(!this.active)return false;
    this.active=false;this.callAbort.abort();this.onToolCalls=undefined;this.tools=undefined;this.issue=issue;this.phase=issue?'failed':'stopped';
    this.draft=undefined;this.rememberPair=undefined;
    clearTimeout(this.timer);this.instructions=undefined;this.turn=undefined;this.canceling=undefined;
    this.retired.clear();this.awaitingCommit.length=0;this.asrItem='';this.asrAt=undefined;
    const ws=this.ws;this.ws=undefined;
    if(ws)this.shutdown=disconnect(ws);
    this.emit('stopped',issue?{issue}:{});
    return true;
  }
  whenClosed(){return this.shutdown;}
}
