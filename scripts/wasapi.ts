/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { endpoint } from '../src/routes.ts';

// Read inventory only. The additional check runs from the developer CLI, never in the plugin.
const query=String.raw`
import json, sounddevice as sd
hosts=sd.query_hostapis()
print(json.dumps([dict(name=d['name'],rate=d['default_samplerate'],
  capture=d['max_input_channels'],render=d['max_output_channels'])
  for d in sd.query_devices() if hosts[d['hostapi']]['name']=='Windows WASAPI'
  and 'CABLE' in d['name'].upper()]))
`;
type Device={name:string;rate:number;capture:number;render:number};
type Side='render'|'capture';

export function analyze(devices:Device[]) {
  const buses=new Map<string,Record<Side,number[]>>();
  for (const d of devices) {
    for (const side of ['render','capture'] as const) {
      if (!Number.isInteger(d[side]) || d[side]<1) continue;
      const name=endpoint(d.name,side==='render'?'INPUT':'OUTPUT');
      if (!name) continue;
      if (!buses.has(name)) buses.set(name,{render:[],capture:[]});
      buses.get(name)![side].push(d.rate);
    }
  }
  const details:string[]=[];
  let count=0;
  function describe(rates:number[]) {
    if (rates.length!==1) return rates.length?'重名':'缺失';
    return Number.isInteger(rates[0]) && rates[0]>0 ? rates[0]+' Hz' : '未知';
  }
  for (const [name,{render,capture}] of buses) {
    const ok=render.length===1 && capture.length===1 && render[0]===48000 && capture[0]===48000;
    if (ok) count++;
    details.push((ok?'[匹配] ':'[待核对] ')+name+' · Input 播放端 '+describe(render)+' · Output 录音端 '+describe(capture));
  }
  details.push('WASAPI 两端唯一且默认均为 48 kHz 的线路有 '+count+' 组，需要两组。默认值不代表实际流格式。');
  return {ok:count>=2,details};
}

export async function inspectWasapi() {
  const python=fileURLToPath(new URL('../.artifacts/field/venv/Scripts/python.exe',import.meta.url));
  try {
    const {stdout}=await promisify(execFile)(python,['-I','-c',query],{windowsHide:true,timeout:10000,maxBuffer:65536});
    return analyze(JSON.parse(stdout));
  } catch {
    return {ok:false,details:['[待核对] 无法枚举 WASAPI。请核对项目内的独立 Python 环境及 sounddevice。']};
  }
}
