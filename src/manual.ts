/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {randomUUID} from 'node:crypto';
import {win32} from 'node:path';
import {record} from './bridge.ts';
import {defaults,delivery,type Delivery} from './delivery.ts';
import {prepareStyle} from './persona.ts';

export const deskActions=['deskDrill','deskVoice','deskStop'] as const;
export type DeskAction=typeof deskActions[number];
type Mode='drill'|'voice';
type Preset={name:string;style:string;delivery:Delivery};
type DeskConfig={toolsRoot:string;personaId:string;preset:Preset};
type Phase='idle'|'starting'|'waiting'|'routed'|'running'|'ending'|'finished'|'failed'|'mismatch';
const latencyKeys=['localDuckMs','localAsrMs','asrPacketMs','packetPlayedMs','packetVoicedMs','nearVoicedMs','nearAsrMs'] as const;
type Summary={played:number;interruptions:number;firstPacketMs?:number;clearMs?:number;resumeMs?:number}
  & Partial<Record<typeof latencyKeys[number],number|null>>;
export type OpenPanel=(root:string,preset:Preset|null,signal:AbortSignal,report:(line:string)=>void)=>Promise<void>;

export function deskPreset(input:unknown):Preset {
  const v=record(input);
  if (typeof v.name!=='string' || typeof v.style!=='string' || v.name!==v.name.trim() ||
      /[\x00-\x1f]/.test(v.name) || Object.keys(v).some(k=>!['name','style','delivery'].includes(k))) throw Error();
  prepareStyle(v.name,v.style);
  return {name:v.name,style:v.style,delivery:delivery(v.delivery===undefined?defaults:v.delivery)};
}

export function manualOptions(input:unknown):DeskConfig|null {
  const v=record(input??{});
  if (v.enabled===undefined || v.enabled===false) return null;
  const {toolsRoot,personaId}=v;
  if (v.enabled!==true || Object.keys(v).some(k=>!['enabled','toolsRoot','personaId','preset'].includes(k))
      || typeof toolsRoot!=='string' || !/^[a-z]:[\\/]/i.test(toolsRoot)
      || /[;<>|"?*\x00-\x1f:]/.test(toolsRoot.slice(2)) || toolsRoot.split(/[\\/]/).includes('..')
      || typeof personaId!=='string' || !personaId || personaId!==personaId.trim() || personaId.length>128) throw Error();
  return {toolsRoot:win32.normalize(toolsRoot),personaId,preset:deskPreset(v.preset)};
}

function count(n:unknown):n is number {
  return typeof n==='number' && Number.isSafeInteger(n) && n>=0 && n<=120000;
}
function summary(p:Record<string,unknown>):Summary|undefined {
  if (!count(p.played) || !count(p.interruptions)) return;
  const result:Summary={played:p.played,interruptions:p.interruptions};
  if (count(p.firstPacketMs)) result.firstPacketMs=p.firstPacketMs;
  for (const k of latencyKeys) {
    const n=p[k];
    if (n===null || count(n)) result[k]=n;
  }
  if (p.lastCut && typeof p.lastCut==='object') {
    const {clearMs,resumeMs}=record(p.lastCut);
    if (count(clearMs)) result.clearMs=clearMs;
    if (count(clearMs) && count(resumeMs) && resumeMs>=clearMs) result.resumeMs=resumeMs;
  }
  return result;
}

const messages={
  idle:'选择一种测试方式。打开小窗后，需在电脑上确认才能开始。',starting:'正在核对本机环境和预设…',
  waiting:'请在电脑核对通话对象和 A/B 线路。',routed:'线路已接入，请在本机小窗确认本次测试。',
  running:'本机测试中。可随时停止，QQ 电话需要手动挂断。',ending:'正在停止本机小窗…',
  finished:'本次测试已结束。请挂断并恢复 QQ 原设备。',failed:'小窗未能正常完成。请核对 QQ、线路和本机运行环境。',
  mismatch:'无法核对通话人格。请检查人格编号和显示名称。'
};

// The host can open or close a prompt. Only the operator at the desktop can
// confirm the peer and provide one-time consent. No account or history access.
export class ManualDesk {
  private config:DeskConfig;
  private matches:(id:string,name:string)=>Promise<boolean>;
  private open:OpenPanel;
  private revision:string=randomUUID();
  private phase:Phase='idle';
  private mode?:Mode;
  private result?:Summary;
  private job?:AbortController;
  private done?:Promise<void>;
  private closed=false;

  constructor(config:DeskConfig,matches:ManualDesk['matches'],open:OpenPanel) {
    this.config=config;
    this.matches=matches;
    this.open=open;
  }

  status() {
    const actions:DeskAction[]=this.closed || this.phase==='ending'?[]:
      this.job?['deskStop']:['deskDrill','deskVoice'];
    return {phase:'manual',revision:this.revision,actions,message:messages[this.phase],
      desk:{phase:this.phase,mode:this.mode,result:this.result && {...this.result}}};
  }

  act(action:string,revision:string) {
    if (revision!==this.revision || !this.status().actions.some(a=>a===action)) return false;
    this.revision=randomUUID();
    if (action==='deskStop') {
      this.phase='ending';
      this.job?.abort();
    } else {
      this.mode=action==='deskVoice'?'voice':'drill';
      this.phase='starting';
      this.result=undefined;
      this.job=new AbortController();
      this.done=this.run(this.job,this.mode);
    }
    return true;
  }

  private async run(job:AbortController,mode:Mode) {
    const {toolsRoot,personaId,preset}=this.config;
    let end:Phase='failed';
    let ready=false,finished=false;
    try {
      if (mode==='voice' && !(await this.matches(personaId,preset.name))) { end='mismatch'; return; }
      if (job.signal.aborted) return;
      await this.open(toolsRoot,mode==='voice'?preset:null,job.signal,line=>{
        if (job.signal.aborted || this.job!==job || finished) return;
        if (line==='panel-ready') {ready=true;this.phase='waiting';return}
        if (!ready) return;
        if (line==='dialogue-started') {this.phase='running';return}
        if (['cancelled','cancel','closed','panel-timeout'].includes(line)) {end='idle';return}
        if (!line.startsWith('{') || line.length>2048) return;
        try {
          const msg=record(JSON.parse(line));
          if (msg.phase==='finished') {
            this.result=summary(msg);
            finished=true;
            end=['limit','user'].includes(String(msg.reason))?'finished':'failed';
            this.phase=end;
          } else if (this.phase!=='running') {
            this.phase=msg.stable===true && msg.mic==='ready' && msg.speaker==='ready' &&
              msg.otherPlayback===false && msg.otherCapture===false?'routed':'waiting';
          }
        } catch { /* Ignore arbitrary output, never forward it. */ }
      });
    } catch {end='failed'}
    finally {
      if (this.job===job) {
        this.phase=job.signal.aborted?'idle':end;
        this.job=undefined;
        this.revision=randomUUID();
      }
    }
  }

  // WhaleLife terminates the plugin worker once its cleanups have settled.
  // Keep the pipes alive while the panel revokes the call and closes.
  async close() {
    this.closed=true;
    this.job?.abort();
    await this.done;
  }
}
