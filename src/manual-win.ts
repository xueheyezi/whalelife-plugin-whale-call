/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {join,dirname,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {record} from './bridge.ts';
import type {OpenPanel} from './manual.ts';

const project=fileURLToPath(new URL('../',import.meta.url));

// The only executable paths come from local installation data. The browser
// cannot supply a command, a path, a prompt, a QQ account or an API key.
export const openWindowsPanel:OpenPanel=async(toolsRoot,preset,signal,report)=>{
  signal.throwIfAborted();
  if (process.platform!=='win32' || !process.env.SystemRoot) throw Error();
  const env:NodeJS.ProcessEnv={};
  for(const [key,value] of Object.entries(process.env)){
    if (/^(SystemRoot|windir|userprofile|appdata|localappdata|path|pathext|temp|tmp|programfiles(?:\(x86\))?|programdata|systemdrive|homedrive|homepath|commonprogramfiles|psmodulepath|comspec|username|userdomain|programw6432)$/i.test(key))
      env[key.toUpperCase()]=value;
  }
  env.PATH=dirname(process.execPath)+';'+env.PATH;
  env.WHALECALL_TOOLS_ROOT=toolsRoot;
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const {stdout}=await promisify(execFile)(shell,['-NoLogo','-NoProfile','-NonInteractive','-File',
    join(project,'scripts','voice-launch.ps1'),'-Desk'],{
    cwd:project,env,signal,timeout:20000,maxBuffer:16384,windowsHide:true,encoding:'utf8',
  });
  signal.throwIfAborted();
  const routes=record(JSON.parse(stdout.trim().split(/\r?\n/).at(-1)??''));
  const {qq,pwsh}=routes;
  if (typeof qq!=='string' || typeof pwsh!=='string' || !isAbsolute(qq) ||
      !isAbsolute(pwsh) || !/\\QQ\.exe$/i.test(qq) || !/\\pwsh\.exe$/i.test(pwsh)) throw Error();
  env.WHALECALL_QQ_EXE=qq;
  env.WHALECALL_MEDIA_MODULE=join(toolsRoot,'.artifacts','field','KoishiRTC-source','bridge','daemon.mjs');
  env.PATH=dirname(pwsh)+';'+env.PATH;
  const python=join(toolsRoot,'.artifacts','field','venv','Scripts','python.exe');
  const panel=spawn(python,['-I','-u',join(project,'scripts','call-panel.py'),
    preset?'--seeduplex':'--rehearse','--hosted'],{env,cwd:project,windowsHide:true,stdio:['pipe','pipe','ignore']});
  return new Promise<void>((resolve,reject)=>{
    let rest='',failed=false;
    let timer:NodeJS.Timeout|undefined;
    const close=()=>{
      if (timer) return;
      panel.stdin.end();
      timer=setTimeout(()=>panel.kill(),4000);
    };
    const fail=()=>{failed=true;close()};
    const startup=setTimeout(fail,15000);
    signal.addEventListener('abort',close,{once:true});
    panel.once('error',fail);
    panel.stdin.on('error',fail);
    panel.stdout.on('error',fail);
    panel.stdout.setEncoding('utf8');
    panel.stdout.on('data',(chunk:string)=>{
      if (failed || signal.aborted) return;
      rest+=chunk;
      if (rest.length>16384) return fail();
      const lines=rest.split('\n');
      rest=lines.pop()??'';
      for (const raw of lines) {
        const line=raw.trim();
        if (line==='panel-ready') clearTimeout(startup);
        report(line);
      }
    });
    panel.once('close',code=>{
      signal.removeEventListener('abort',close);
      clearTimeout(startup);
      clearTimeout(timer);
      if (failed || code!==0) reject(Error('本机窗口已中止'));
      else resolve();
    });
    if (signal.aborted) close();
    else panel.stdin.write(JSON.stringify({preset})+'\n');
  });
};
