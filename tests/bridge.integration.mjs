/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {IdentityError, inspect} from '../src/bridge.ts';
import {Media} from '../src/media.ts';
import {CallControl} from '../src/control.ts';
import {nativeRoutes} from '../src/routes.ts';
import {format} from '../src/pcm.ts';

const host='127.0.0.1';
const secret=()=>randomBytes(32).toString('hex');
const selfId='10000001',peerId='10000002';
const pluginPath=process.env.WHALECALL_HTTP_MODULE;
const daemonPath=process.env.WHALECALL_MEDIA_MODULE;
if (!pluginPath || !daemonPath) throw Error('请指定已核对的控制插件 HTTP 模块和媒体服务模块。');

async function listen(server) {
  server.listen(0,host);
  await once(server,'listening');
  return server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  const closed=once(server,'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

async function eventually(check) {
  for (let i=0;i<80;i++) {
    if(await check()) return;
    await delay(50);
  }
  assert.fail('等待桥接状态更新超时');
}

// This process uses only temporary loopback ports and one-use random secrets.
// It never imports the NapCat application, requests login or opens real devices.
test('独立控制插件与原版媒体服务联测，换号锁定、掉线暂停、停用释放端口',{timeout:18000},async t=>{
  const token=secret(),mediaToken=secret();
  let opened=0;
  const mutations=[];
  const avHost={bootId:'lab-av',ready:true,pluginFound:true,routeReady:true,
    nativeProfile:{id:'qq-win32-9.9.36-53644-x64'},audioRouting:{ready:true,selection:{
      input:{id:12,name:'CABLE-B Output (VB-Audio Cable B)'},
      output:{id:34,name:'CABLE-A Input (VB-Audio Cable A)'},
    }}};
  const av=createServer(async(req,res)=>{
    if (req.headers.authorization!=='Bearer '+token) return res.writeHead(401).end();
    // During capabilities polling KoishiRTC synchronizes an empty session even at idle.
    if (req.method==='POST' && req.url==='/v1/video/session') {
      const chunks=[];
      for await(const chunk of req) chunks.push(chunk);
      try {
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')),
          {callId:null,selfUid:null,participants:[]});
        return res.end(JSON.stringify({ok:true,data:{}}));
      } catch { /* Reject any nonempty or unexpected request. */ }
    }
    if(req.method!=='GET') mutations.push([req.method,req.url.split('?')[0]]);
    if(req.method!=='GET'||req.url!=='/v1/status') return res.writeHead(404).end();
    res.end(JSON.stringify({ok:true,data:avHost}));
  });
  t.after(()=>close(av));
  const avPort=await listen(av);
  const reservation=createServer();
  const port=await listen(reservation);
  const core={selfInfo:{uin:selfId}};
  // Override all endpoints before import. No fallback to installed credentials.
  Object.assign(process.env,{
    KOISHI_RTC_QQ_BRIDGE_HOST:host,KOISHI_RTC_QQ_BRIDGE_PORT:String(port),
    KOISHI_RTC_QQ_AV_HOST_HOST:host,KOISHI_RTC_QQ_AV_HOST_PORT:String(avPort),
    KOISHI_RTC_QQ_BRIDGE_TOKEN:token,KOISHI_RTC_QQ_BRIDGE_TOKEN_FILE:'',
    KOISHI_RTC_QQ_MEDIA_ENABLED:'true',
  });
  await close(reservation);
  const plugin=await import(new URL('./index.mjs',pathToFileURL(pluginPath)));
  const {createDaemon}=await import(pathToFileURL(daemonPath));
  const audio=Object.assign(new EventEmitter(),{diagnostics:async()=>[],
    start:async()=>{opened++;throw Error('禁止开启设备')},stop:async()=>{}});
  const daemon=await createDaemon({host,port:0,token:mediaToken,account:{platform:'onebot',selfId},
    qq:{url:'http://'+host+':'+port,token},audio:format},{audio});
  const stop=new AbortController();
  let media;
  try{
    await plugin.plugin_init({core});
    const endpoint='http://'+host+':'+port+'/v1/status';
    assert.equal((await fetch(endpoint)).status,401);
    const obs=await inspect({selfId,port,token},true);
    const lines={receiveLine:'CABLE-A',sendLine:'CABLE-B'};
    assert.deepEqual(nativeRoutes(obs.state.host.audioRouting),lines);
    assert.equal(obs.state.call,null);
    const address=await daemon.start();
    assert.equal(address.address,host);
    const url='http://'+host+':'+address.port+'/v1/status';
    assert.equal((await fetch(url)).status,401);
    media=new Media({...lines,port:address.port,token:mediaToken},selfId,peerId);
    const control=new CallControl({selfId,peerId,port,sessionId:'test',personaId:'test',
      autoAnswer:false,allowDial:false},token,stop.signal,{
        media,validateBinding:async()=>true,persist:async()=>{mutations.push('persist')}});
    const ready=()=>media.available(stop.signal);
    await eventually(ready);
    await control.poll();
    assert.equal(control.status().phase,'idle');
    assert.deepEqual(control.status().actions,[]);
    core.selfInfo={uin:'10000009'};
    await assert.rejects(inspect({selfId,port,token}),IdentityError);
    await control.poll();
    assert.equal(control.status().phase,'locked');
    await eventually(async()=>!await ready());
    core.selfInfo={uin:selfId};
    await control.poll();
    assert.equal(control.status().phase,'locked');
    await eventually(ready);
    await plugin.plugin_cleanup();
    await assert.rejects(inspect({selfId,port,token}));
    await eventually(async()=>!await ready());
    assert.equal(opened,0);
    assert.deepEqual(mutations,[]);
    const report=JSON.stringify(control.status());
    assert.ok(!report.includes(token) && !report.includes(mediaToken) && !report.includes(selfId));
  } finally {
    stop.abort();
    media?.close();
    await daemon.stop();
    await plugin.plugin_cleanup();
  }
});
