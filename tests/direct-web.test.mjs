/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';
import vm from 'node:vm';
import WebSocket from 'ws';
import {fakeSeed,asr,tts} from './fake-seed.mjs';
import {createDirectServer} from '../src/direct-server.ts';

const directory=fileURLToPath(new URL('../web-call/',import.meta.url));
const worklet=await readFile(new URL('../web-call/worklet.js',import.meta.url),'utf8');
const app=await readFile(new URL('../web-call/app.js',import.meta.url),'utf8');
const until=async fn=>{
  const end=Date.now()+4000;
  while(!fn()){if(Date.now()>end)throw Error('fixture deadline');await delay(5);}
};
const allowedLocal=async(t,extra={})=>{
  const seed=await fakeSeed(t);
  const server=createDirectServer({model:seed.options,instructions:'fixture-only',personaName:'测试鱼',
    staticDir:directory,port:0,...extra});
  const info=await server.start();t.after(()=>server.close());
  return {seed,server,info};
};

test('direct page serves only local CSP-protected assets with no inline script/style or remote code',async t=>{
  const {info}=await allowedLocal(t);
  for(const path of ['/','/styles.css','/app.js','/worklet.js','/manifest.webmanifest','/icon.svg','/icon-192.png','/icon-512.png','/apple-touch-icon.png','/day.webp','/night.webp','/face.js','/viseme.js']){
    const res=await fetch(new URL(path,info.url));assert.equal(res.status,200);
    if(path.endsWith('.webp'))assert.equal(res.headers.get('content-type'),'image/webp');
    const csp=res.headers.get('content-security-policy');
    assert.ok(csp.includes("script-src 'self'")&&csp.includes("style-src 'self'"));
    assert.ok(!csp.includes('unsafe-inline')&&!csp.includes('unsafe-eval'));
    assert.equal(res.headers.get('cache-control'),'no-store');await res.arrayBuffer();
  }
  const html=await (await fetch(info.url)).text();
  assert.match(html,/<script defer src="\/app\.js"><\/script>/);
  assert.ok(html.indexOf('src="/viseme.js"')<html.indexOf('src="/face.js"'));
  assert.match(html,/<link rel="stylesheet" href="\/styles\.css">/);
  assert.doesNotMatch(html,/<style\b|\s(?:style|on[a-z]+)\s*=|(?:href|src)="https?:/i);
  assert.ok(app.indexOf("history.replaceState(null,'','/')")<app.indexOf('new WebSocket'));
  assert.doesNotMatch(app,/localStorage|sessionStorage|document\.cookie/);
  assert.equal((await fetch(new URL('/favicon.ico',info.url))).status,404);
});

test('portrait PWA manifest, icon and build allowlist include only local assets',async t=>{
  const {info}=await allowedLocal(t);
  const response=await fetch(new URL('/manifest.webmanifest',info.url));
  assert.equal(response.headers.get('content-type'),'application/manifest+json;charset=utf-8');
  const manifest=await response.json();
  assert.equal(manifest.name,'鲸语 · 实时通话');assert.equal(manifest.short_name,'鲸语');
  assert.equal(manifest.start_url,'/');assert.equal(manifest.display,'standalone');
  assert.equal(manifest.orientation,'portrait');assert.equal(manifest.theme_color,'#edf6ff');
  assert.equal(manifest.background_color,'#edf6ff');
  assert.ok(manifest.icons.some(i=>i.src==='/icon-192.png'&&i.type==='image/png'));
  assert.ok(manifest.icons.some(i=>i.src==='/icon-512.png'&&i.type==='image/png'));
  assert.ok(manifest.icons.some(i=>i.src==='/icon.svg'));
  const iconPng=await fetch(new URL('/icon-192.png',info.url));
  assert.equal(iconPng.headers.get('content-type'),'image/png');
  const pngBytes=new Uint8Array(await iconPng.arrayBuffer());
  assert.deepEqual([...pngBytes.slice(0,4)],[0x89,0x50,0x4e,0x47]);
  const icon=await fetch(new URL('/icon.svg',info.url));
  assert.equal(icon.headers.get('content-type'),'image/svg+xml;charset=utf-8');
  assert.doesNotMatch(await icon.text(),/<script\b|\son\w+=|(?:href|src)="https?:/i);
  const html=await (await fetch(info.url)).text();
  assert.match(html,/viewport-fit=cover/);assert.match(html,/name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html,/rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html,/id="pairCode" type="password"/);assert.match(html,/details id="timings"/);
  const css=await (await fetch(new URL('/styles.css',info.url))).text();
  assert.match(css,/safe-area-inset-bottom/);
  const build=await readFile(new URL('../scripts/build.mjs',import.meta.url),'utf8');
  for(const file of ['web-call/manifest.webmanifest','web-call/icon.svg','web-call/icon-192.png','web-call/icon-512.png','web-call/apple-touch-icon.png','web-call/day.webp','web-call/night.webp','web-call/face.js','web-call/viseme.js'])assert.ok(build.includes("'"+file+"'"));
});

function processors(rate){
  const classes=new Map();
  const context=vm.createContext({sampleRate:rate,Float32Array,ArrayBuffer,DataView,
    AudioWorkletProcessor:class{
      constructor(){this.messages=[];this.port={postMessage:(data,transfer)=>this.messages.push({data,transfer})};}
    },
    registerProcessor:(name,ctor)=>classes.set(name,ctor)});
  vm.runInContext(worklet,context);
  return {capture:()=>new (classes.get('whale-capture'))(),play:()=>new (classes.get('whale-playback'))()};
}
function capture(rate,hz,amplitude=.7){
  const p=processors(rate).capture(),n=Math.round(rate*.2);
  for(let start=0;start<n;start+=128){
    const input=Float32Array.from({length:Math.min(128,n-start)},(_,i)=>amplitude*Math.sin(2*Math.PI*hz*(start+i)/rate));
    const monitor=new Float32Array(input.length).fill(1);
    assert.equal(p.process([[input]],[[monitor]]),true);
    assert.ok(monitor.every(v=>v===0));
  }
  return p.messages;
}
test('capture resamples 44.1/48k exactly into transferable 640-byte PCM16k frames and suppresses aliasing',()=>{
  for(const rate of [44100,48000,96000,16000]){
    const frames=capture(rate,1000);
    assert.equal(frames.length,10);
    for(const {data,transfer} of frames){
      assert.equal(data.type,'capture');assert.equal(data.pcm.byteLength,640);
      assert.ok(transfer[0]===data.pcm);
      assert.ok(Number.isFinite(data.rms)&&data.rms>=0&&data.rms<=1);
      assert.ok(Buffer.from(data.pcm).some(v=>v!==0));
    }
  }
  const speech=capture(48000,1000).at(-1).data.rms;
  const high=capture(48000,18000).at(-1).data.rms;
  assert.ok(high<speech*.1);
});
const pcm=(count,value=3000)=>{
  const data=new ArrayBuffer(count*2),view=new DataView(data);
  for(let i=0;i<count;i++)view.setInt16(i*2,value,true);
  return data;
};
const message=(p,data)=>p.port.onmessage({data});
const render=(p,count=128)=>{const out=new Float32Array(count);p.process([],[[out]]);return out;};
const events=(p,type)=>p.messages.filter(x=>x.data.type===type).map(x=>x.data);

test('playback waits for 40ms or flush, interpolates and emits first/drained once for the correct turn',()=>{
  const p=processors(48000).play();
  message(p,{type:'audio',turnId:1,pcm:pcm(959)});
  assert.ok(render(p).every(n=>n===0));assert.equal(events(p,'first_audio').length,0);
  message(p,{type:'audio',turnId:1,pcm:pcm(1)});
  assert.ok(render(p).some(n=>n!==0));assert.equal(events(p,'first_audio')[0].turnId,1);
  message(p,{type:'flush',turnId:1});
  for(let i=0;i<20;i++)render(p);
  assert.equal(events(p,'first_audio').length,1);assert.equal(events(p,'drained').length,1);
  assert.equal(events(p,'drained')[0].turnId,1);
  message(p,{type:'audio',turnId:2,pcm:pcm(20,1)});
  assert.ok(render(p).every(n=>n===0));
  message(p,{type:'flush',turnId:2});assert.ok(render(p).some(n=>n!==0));
  assert.equal(events(p,'first_audio').at(-1).turnId,2);assert.equal(events(p,'drained').at(-1).turnId,2);
  const q=processors(48000).play(),ramp=new ArrayBuffer(8),v=new DataView(ramp);
  [0,10000,20000,30000].forEach((n,i)=>v.setInt16(i*2,n,true));
  message(q,{type:'audio',turnId:1,pcm:ramp});message(q,{type:'flush',turnId:1});
  const output=render(q,8);
  assert.ok(Math.abs(output[1]-5000/32768)<1e-6);
  assert.ok(Math.abs(output[3]-15000/32768)<1e-6);
});

test('clear empties the 30-second ring immediately, fades at most 3ms and rejects earlier generations',()=>{
  const p=processors(48000).play();
  message(p,{type:'audio',turnId:1,pcm:pcm(2000)});render(p);
  message(p,{type:'clear',turnId:2,requestId:7});
  assert.equal(p.size,0);assert.equal(events(p,'cleared').length,1);assert.equal(events(p,'cleared')[0].requestId,7);
  message(p,{type:'audio',turnId:1,pcm:pcm(2000)});message(p,{type:'flush',turnId:1});
  const fade=render(p,256);
  assert.ok(fade[0]!==0&&fade.slice(144).every(n=>n===0));
  assert.equal(p.size,0);
  message(p,{type:'audio',turnId:3,pcm:pcm(24000*30+1)});
  assert.equal(events(p,'overflow').length,1);assert.equal(p.size,0);
  message(p,{type:'audio',turnId:3,pcm:pcm(960)});assert.ok(render(p).some(n=>n!==0));
  assert.equal(events(p,'first_audio').at(-1).turnId,3);
});

test('40/80/120ms profiles prebuffer exact samples; two nonflushed underruns grow buffer up to 120ms',()=>{
  for(const ms of [40,80,120]){
    const p=processors(24000).play();message(p,{type:'profile',prebufferMs:ms});
    message(p,{type:'audio',turnId:1,pcm:pcm(ms*24-1)});
    assert.ok(render(p).every(x=>x===0));
    message(p,{type:'audio',turnId:1,pcm:pcm(1)});
    assert.ok(render(p).some(x=>x!==0));
    message(p,{type:'flush',turnId:1});render(p,ms*24+128);
    assert.equal(events(p,'jitter').length,0);assert.equal(events(p,'drained').length,1);
  }
  const p=processors(24000).play();
  function underrun(){
    message(p,{type:'audio',turnId:1,pcm:pcm(p.prebufferMs*24-p.size)});
    render(p,p.prebufferMs*24+128);
  }
  underrun();assert.equal(p.prebufferMs,40);assert.equal(events(p,'jitter').length,0);
  underrun();assert.equal(p.prebufferMs,80);assert.equal(events(p,'jitter').at(-1).prebufferMs,80);
  underrun();underrun();assert.equal(p.prebufferMs,120);assert.equal(events(p,'jitter').at(-1).prebufferMs,120);
  underrun();underrun();assert.equal(events(p,'jitter').length,2);
  message(p,{type:'profile',prebufferMs:40});assert.equal(p.prebufferMs,40);assert.equal(p.underruns,0);
  message(p,{type:'profile',prebufferMs:41});assert.equal(p.prebufferMs,40);
});

test('manual pairing extracts only a valid code or exact same-origin link; background deadline cancels or expires once',()=>{
  const sandbox=vm.createContext({URL,URLSearchParams});vm.runInContext(app,sandbox);
  const parse=vm.runInContext('parsePairing',sandbox),token='z'.repeat(43),origin='https://phone.fixture.invalid';
  for(const input of [token,' '+token+' ','#token='+token,origin+'/#token='+token]){
    assert.ok(parse(input,origin)===token);
  }
  for(const input of ['short','https://other.fixture.invalid/#token='+token,
    origin+'/path#token='+token,origin+'/?secret=1#token='+token,origin+'/#token='+token+'&x=1',
    '#token='+token+'&token='+token,'http://phone.fixture.invalid/#token='+token]){
    assert.equal(parse(input,origin),'');
  }
  const Deadline=vm.runInContext('HiddenDeadline',sandbox);
  let now=1000,expired=0,id=0;const jobs=new Map();
  const guard=new Deadline(()=>expired++,()=>now,(fn,ms)=>{jobs.set(++id,{fn,ms});return id;},key=>jobs.delete(key));
  guard.update(true,true);assert.equal([...jobs.values()][0].ms,15000);
  now+=14999;guard.update(false,true);assert.equal(expired,0);assert.equal(jobs.size,0);
  guard.update(true,true);now+=15000;const timer=[...jobs.values()][0];timer.fn();assert.equal(expired,1);
  guard.update(false,true);assert.equal(expired,1);
  guard.update(true,true);now+=18000;guard.update(false,true);assert.equal(expired,2);
  guard.update(true,true);guard.update(true,false);assert.equal(jobs.size,0);
  // keepBackgroundCall disables the 15-second hidden hangup until re-enabled.
  guard.setEnabled(false);guard.update(true,true);assert.equal(jobs.size,0);
  now+=60000;guard.update(false,true);assert.equal(expired,2);
  guard.setEnabled(true);guard.update(true,true);assert.equal([...jobs.values()][0].ms,15000);
  now+=15000;guard.update(false,true);assert.equal(expired,3);
});

test('browser application emits played only for the drained current generation after provider listening, never after a local clear',async()=>{
  const wire=[],elements=new Map(),nodes=[],sockets=[];
  const element=id=>{
    if(!elements.has(id))elements.set(id,{dataset:{},parentElement:{dataset:{}},value:id==='eot'?'server':id==='buffer'?'40':'',
      checked:id==='barge',handlers:new Map(),setAttribute(){},addEventListener(type,fn){this.handlers.set(type,fn);}});
    return elements.get(id);
  };
  class Socket{
    static OPEN=1;
    constructor(){this.readyState=1;this.bufferedAmount=0;this.handlers=new Map();sockets.push(this);}
    addEventListener(type,fn){this.handlers.set(type,fn);}
    send(data){if(typeof data==='string')wire.push(JSON.parse(data));}
    emit(type,event={}){this.handlers.get(type)?.(event);}
    msg(data){this.emit('message',{data:JSON.stringify(data)});}
    close(){this.readyState=3;}
  }
  class Context{
    constructor(){this.state='running';this.destination={};this.audioWorklet={addModule:async()=>{}};}
    resume(){return Promise.resolve();}
    close(){this.state='closed';return Promise.resolve();}
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
  }
  class Worklet{
    constructor(_ctx,name){this.name=name;this.port={postMessage(){}};nodes.push(this);}
    connect(){} disconnect(){}
  }
  const location={hash:'#token='+'x'.repeat(43),hostname:'127.0.0.1',host:'127.0.0.1:6130',
    protocol:'http:',origin:'http://127.0.0.1:6130'};
  const sandbox=vm.createContext({URL,URLSearchParams,ArrayBuffer,DataView,performance,location,
    history:{replaceState(){location.hash='';}},window:{AudioContext:Context,matchMedia:()=>({matches:true}),addEventListener(){}},
    document:{getElementById:element,hidden:false,addEventListener(){}},
    navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){}}]})}},
    WebSocket:Socket,AudioWorkletNode:Worklet,setTimeout:()=>1,clearTimeout(){},setInterval(){}});
  vm.runInContext(app,sandbox);
  const ws=sockets[0];ws.emit('open');ws.msg({type:'ready',personaName:'测试鱼',maxSeconds:60,eotMode:'server',bargeIn:true,keepBackgroundCall:true});
  assert.equal(element('keepBg').checked,true);
  element('keepBg').checked=false;element('keepBg').handlers.get('change')();
  assert.deepEqual(wire.at(-1),{type:'config',eotMode:'server',bargeIn:true,keepBackgroundCall:false});
  element('keepBg').checked=true;element('keepBg').handlers.get('change')();
  assert.deepEqual(wire.at(-1),{type:'config',eotMode:'server',bargeIn:true,keepBackgroundCall:true});
  element('start').handlers.get('click')();
  await until(()=>wire.some(m=>m.type==='start'));
  assert.equal(wire.find(m=>m.type==='start').keepBackgroundCall,true);
  ws.msg({type:'event',kind:'ready',turnId:0});
  for(const [toolState,hint] of [['running','正在协调 WhaleLife 后台任务。'],['completed','后台状态已返回，等待语音回复。'],['failed','后台任务未能完成。']]){
    ws.msg({type:'event',kind:'tool',turnId:0,toolState,private:'should-not-appear'});
    assert.equal(element('hint').textContent,hint);
  }
  const playout=nodes.find(n=>n.name==='whale-playback');
  const drain=turnId=>playout.port.onmessage({data:{type:'drained',turnId}});
  const receipts=()=>wire.filter(m=>m.type==='played');
  ws.msg({type:'event',kind:'speaking',turnId:1});drain(1);
  assert.equal(receipts().length,0);
  ws.msg({type:'event',kind:'listening',turnId:1});drain(1);
  assert.deepEqual(receipts(),[{type:'played',turnId:1}]);
  ws.msg({type:'event',kind:'speaking',turnId:2});drain(1);
  element('interrupt').handlers.get('click')();drain(2);
  ws.msg({type:'event',kind:'clear',turnId:3});ws.msg({type:'event',kind:'listening',turnId:3});
  drain(2);assert.equal(receipts().length,1);
  element('hangup').handlers.get('click')();
});

test('adaptive local VAD needs three opening frames, exactly one 280/450ms commit, or five high playback frames for barge-in',()=>{
  const sandbox=vm.createContext({});vm.runInContext(app,sandbox);
  const make=()=>vm.runInContext('new LocalVad()',sandbox);
  for(const ms of [280,450,0]){
    const v=make(),settings={muted:false,playing:false,bargeIn:true,eotMs:ms};let now=0;
    const observe=level=>v.observe(level,now+=20,settings);
    for(let i=0;i<30;i++)observe(.002);
    assert.equal(observe(.12).opened,false);assert.equal(observe(.12).opened,false);assert.equal(observe(.12).opened,true);
    const waits=ms?Math.ceil(ms/20):30;
    for(let i=1;i<waits;i++)assert.equal(observe(0).commit,false);
    assert.equal(observe(0).commit,ms!==0);
    for(let i=0;i<40;i++)assert.equal(observe(0).commit,false);
    if(ms)assert.equal(v.manual(),false);
    else {assert.equal(v.manual(),true);assert.equal(v.manual(),false);}
    // Speaking again after an unanswered commit must re-open and allow a fresh commit.
    assert.equal(observe(.12).opened,false);assert.equal(observe(.12).opened,false);assert.equal(observe(.12).opened,true);
    assert.equal(v.committed,false);
  }
  const v=make(),settings={muted:false,playing:true,bargeIn:true,eotMs:280};
  for(let i=0;i<4;i++)assert.equal(v.observe(.2,20*i,settings).interrupt,false);
  assert.equal(v.observe(.2,100,settings).interrupt,true);
  v.reset();for(let i=0;i<20;i++)assert.equal(v.observe(.9,20*i,{...settings,muted:true}).interrupt,false);
  assert.equal(v.talking,false);assert.equal(v.committed,false);
});

test('status is allowlisted and server close reflects actual failed provider acknowledgment, not merely local exit',async t=>{
  const statuses=[],f=await allowedLocal(t,{onStatus:s=>statuses.push(s)});
  const url=f.info.url.replace('http:','ws:')+'ws',ws=new WebSocket(url,{origin:new URL(f.info.url).origin});
  const messages=[];ws.on('message',data=>messages.push(JSON.parse(data.toString())));
  await once(ws,'open');ws.send(JSON.stringify({type:'auth',token:f.info.token}));
  await until(()=>messages.some(m=>m.type==='ready'));ws.send('{"type":"start"}');
  await until(()=>messages.some(m=>m.kind==='ready'));
  const remote=f.seed.sessions[0].socket;remote.removeAllListeners('message');
  remote.on('message',()=>remote.terminate());
  const confirmed=await f.server.close();
  assert.equal(confirmed,false);assert.ok(statuses.some(s=>s.phase==='connected'));assert.ok(statuses.some(s=>s.phase==='calling'));
  assert.ok(statuses.some(s=>s.phase==='ended'&&s.closed===false));
  assert.ok([f.info.token,f.seed.key,'fixture-only'].every(s=>!JSON.stringify(statuses).includes(s)));
});

// Optional preinstalled Playwright only. Do not install or download anything,
// and do not attach to a user's browser/profile. All requests stay on loopback.
const playwrightPath=process.env.WHALECALL_PLAYWRIGHT;
let chromium,browserChannel;
if(playwrightPath){
  try{
    const require=createRequire(import.meta.url);
    let mod;
    try{mod=require(playwrightPath);}catch{mod=await import(pathToFileURL(playwrightPath).href);}
    const candidate=mod.chromium??mod.default?.chromium;
    if(candidate){
      if(existsSync(candidate.executablePath()))chromium=candidate;
      else {chromium=candidate;browserChannel='chrome';}
    }
  }catch{/* Missing optional local installation: explicitly skipped. */}
}
const browserSafetyArgs=['--disable-background-networking','--disable-sync','--disable-component-update',
  '--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
  '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio'];
test('optional headless Chrome: 390px portrait, fragment and manual pairing, buffer switch, fake audio, interrupt, hangup and no console errors',
  {skip:chromium?false:'WHALECALL_PLAYWRIGHT with installed Chromium not available'},async t=>{
    const remembered=[],f=await allowedLocal(t,{prepareSession:async()=>({instructions:'fixture only',
      remember:pair=>remembered.push(pair)})});let browser;
    try{
      browser=await chromium.launch({...(browserChannel?{channel:browserChannel}:{}),headless:true,
        args:[...browserSafetyArgs,'--autoplay-policy=no-user-gesture-required']});
      const context=await browser.newContext({permissions:['microphone'],viewport:{width:390,height:844},serviceWorkers:'block'});
      await context.route('**/*',route=>{
        const url=new URL(route.request().url());
        return url.origin===new URL(f.info.url).origin||url.protocol==='data:'?route.continue():route.abort();
      });
      const errors=[];
      const observe=page=>{page.on('console',msg=>{if(msg.type()==='error')errors.push(1);});page.on('pageerror',()=>errors.push(1));};
      const linked=await context.newPage();observe(linked);
      await linked.goto(f.info.url+'#token='+f.info.token);
      await linked.waitForSelector('#start:not([disabled])');
      assert.equal(await linked.evaluate(()=>location.hash===''&&document.documentElement.scrollWidth<=innerWidth),true);
      await linked.close();await until(()=>!f.server.status().connected);
      const page=await context.newPage();observe(page);
      await page.goto(f.info.url);
      await page.waitForSelector('#pairCode:visible');
      assert.ok(!await page.isVisible('#start'));
      await page.emulateMedia({colorScheme:'light'});
      await page.waitForSelector('html[data-theme=day]');
      await page.click('#theme');
      assert.ok(await page.evaluate(()=>getComputedStyle(document.querySelector('.portrait')).backgroundImage.includes('/night.webp')));
      await page.click('#theme');
      assert.ok(await page.evaluate(()=>getComputedStyle(document.querySelector('.portrait')).backgroundImage.includes('/day.webp')));
      await page.fill('#pairCode',f.info.url+'#token='+f.info.token);await page.click('#pairSubmit');
      await page.waitForSelector('#start:not([disabled])');
      assert.equal(await page.evaluate(()=>location.hash===''&&document.querySelector('#pairCode').value===''&&document.documentElement.scrollWidth<=innerWidth),true);
      await page.setViewportSize({width:360,height:780});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.setViewportSize({width:390,height:844});
      await page.selectOption('#buffer','80');
      await page.waitForFunction(()=>document.querySelector('#bufferState').textContent.includes('80 ms'));
      await page.click('label[for="barge"]');await page.click('#start');
      await until(()=>f.seed.input.some(e=>e.type==='input_audio_buffer.append'));
      assert.ok(f.seed.input.filter(e=>e.type==='input_audio_buffer.append').every(e=>Buffer.from(e.audio,'base64').length===640));
      await page.click('#mute');await delay(100);
      assert.equal(await page.textContent('#muteLabel'),'取消静音');
      assert.ok(await page.isVisible('#mute svg')&&!await page.isVisible('#start'));
      await page.click('#mute');
      assert.ok(f.seed.input.some(e=>e.type==='input_audio_buffer.append'&&Buffer.from(e.audio,'base64').every(b=>b===0)));
      f.seed.output('started',1);f.seed.output('delta',1,{delta:Buffer.from(pcm(12000)).toString('base64')});
      await page.waitForFunction(()=>document.querySelector('#hint').textContent.includes('听得到声音时'));
      await page.click('#interrupt');
      await until(()=>f.seed.input.some(e=>e.type==='response.cancel'));
      f.seed.send('response.canceled',{response_id:'r1'});
      await page.click('#commit');
      await until(()=>f.seed.input.some(e=>e.type==='input_audio_buffer.commit'));
      f.seed.send(asr+'started',{item_id:'second'});
      f.seed.send(asr+'completed',{item_id:'second',transcript:'测试通话'});
      f.seed.send('response.output_text.done',{question_id:'q2',response_id:'r2',text:'收到啦'});
      f.seed.output('started',2);f.seed.output('delta',2,{delta:Buffer.from(pcm(2400)).toString('base64')});f.seed.output('done',2);
      await until(()=>remembered.length===1);
      await page.click('#hangup');
      await page.waitForFunction(()=>document.querySelector('#state').textContent==='通话已结束');
      assert.ok(f.seed.input.some(e=>e.type==='session.close'));assert.equal(errors.length,0);
    }catch{throw Error('headless direct browser fixture failed');}
    finally{if(browser)await browser.close();}
  });
test('portrait blinks at rest and moves lips only on local playback, closing on pause, interrupt and reduced motion',
  {skip:chromium?false:'WHALECALL_PLAYWRIGHT with installed Chromium not available'},async t=>{
    const f=await allowedLocal(t);
    const browser=await chromium.launch({...(browserChannel?{channel:browserChannel}:{}),headless:true,
      args:browserSafetyArgs});
    t.after(()=>browser.close());
    const page=await browser.newPage({permissions:['microphone'],reducedMotion:'no-preference',viewport:{width:360,height:800},serviceWorkers:'block'});
    const errors=[];
    page.on('pageerror',()=>errors.push('pageerror'));
    await page.route('**/*',r=>new URL(r.request().url()).origin===new URL(f.info.url).origin?r.continue():r.abort());
    await page.goto(f.info.url+'#token='+f.info.token);
    await page.waitForSelector('#start:enabled');
    const shape=()=>page.getAttribute('#lips','d');
    const rest=await shape();
    const moved=()=>page.waitForFunction(d=>document.getElementById('lips').getAttribute('d')!==d,rest,{timeout:2000});
    const blinkPhase=v=>page.waitForFunction(visibility=>document.getElementById('blink').getAttribute('visibility')===visibility,v,{timeout:7000});
    await blinkPhase('visible');await blinkPhase('hidden');
    await page.click('label[for="barge"]');
    await page.click('#start');
    await until(()=>f.seed.events('input_audio_buffer.append').length>6);
    assert.equal(await shape(),rest);
    const play=(count,value)=>f.seed.output('delta',1,{delta:Buffer.from(pcm(count,value)).toString('base64')});
    f.seed.output('started',1);
    play(4800,0);await delay(110);
    assert.equal(await shape(),rest);
    play(12000,5000);
    await moved();
    play(9600,0);
    await page.waitForFunction(d=>document.getElementById('lips').getAttribute('d')===d,rest,{timeout:1800});
    play(18000,4500);await moved();
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.waitForFunction(d=>document.getElementById('lips').getAttribute('d')===d,rest,{timeout:800});
    assert.equal(await page.getAttribute('#blink','visibility'),'hidden');
    assert.equal(await page.getAttribute('#motion','aria-pressed'),'false');
    await page.click('#motion');
    await moved();
    await page.click('#motion');
    assert.equal(await shape(),rest);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await moved();await page.click('#interrupt');
    assert.equal(await shape(),rest);await delay(100);assert.equal(await shape(),rest);
    f.seed.send('response.canceled',{response_id:'r1'});
    await page.click('#hangup');
    assert.equal(await shape(),rest);
    assert.deepEqual(errors,[]);
  });
test('portrait expression defaults ON even when OS reduced motion is active on initial load, user can toggle OFF and ON',
  {skip:chromium?false:'WHALECALL_PLAYWRIGHT with installed Chromium not available'},async t=>{
    const f=await allowedLocal(t),browser=await chromium.launch({...(browserChannel?{channel:browserChannel}:{}),
      headless:true,args:browserSafetyArgs});
    try{
      const page=await browser.newPage({permissions:['microphone'],reducedMotion:'reduce',viewport:{width:360,height:800},serviceWorkers:'block'});
      const errors=[];page.on('pageerror',()=>errors.push(1));
      await page.route('**/*',route=>new URL(route.request().url()).origin===new URL(f.info.url).origin?route.continue():route.abort());
      await page.goto(f.info.url+'#token='+f.info.token);await page.waitForSelector('#start:enabled');
      assert.equal(await page.getAttribute('#motion','aria-pressed'),'true');
      assert.equal(await page.textContent('#motionLabel'),'表情开');
      const rest=await page.getAttribute('#lips','d');
      await page.waitForFunction(()=>document.getElementById('blink').getAttribute('visibility')==='visible',null,{timeout:7000});
      await page.click('label[for="barge"]');await page.click('#start');
      await until(()=>f.seed.events('input_audio_buffer.append').length>5);
      f.seed.output('started',1);f.seed.output('delta',1,{delta:Buffer.from(pcm(24000,4500)).toString('base64')});
      await page.waitForFunction(d=>document.getElementById('lips').getAttribute('d')!==d,rest,{timeout:2500});
      await page.click('#motion');assert.equal(await page.getAttribute('#motion','aria-pressed'),'false');
      assert.equal(await page.textContent('#motionLabel'),'表情关');
      assert.equal(await page.getAttribute('#lips','d'),rest);
      assert.equal(await page.getAttribute('#blink','visibility'),'hidden');
      await page.click('#motion');assert.equal(await page.getAttribute('#motion','aria-pressed'),'true');
      f.seed.output('delta',1,{delta:Buffer.from(pcm(12000,4500)).toString('base64')});
      await page.waitForFunction(d=>document.getElementById('lips').getAttribute('d')!==d,rest,{timeout:2500});
      await page.click('#hangup');assert.equal(await page.getAttribute('#lips','d'),rest);
      assert.equal(errors.length,0);
    }catch{throw Error('headless initial reduced-motion fixture failed');}
    finally{await browser.close();}
  });
test('timed portrait cues follow speaker time, skip missed frames, handle closure and leave no timer after stop',async()=>{
  const code=await readFile(new URL('../web-call/face.js',import.meta.url),'utf8');
  const elements=new Map(),frames=new Map();
  const getElementById=name=>{
    if(!elements.has(name)){
      const attrs=new Map([['d','rest']]);
      elements.set(name,{getAttribute:key=>attrs.get(key),setAttribute:(key,value)=>attrs.set(key,value),addEventListener(){}});
    }
    return elements.get(name);
  };
  let index=0,time=0;
  const window={};
  vm.runInNewContext(code,{window,document:{getElementById,addEventListener(){},hidden:false},
    matchMedia:()=>({matches:false}),setTimeout:()=>0,clearTimeout(){},performance:{now:()=>time},
    requestAnimationFrame:fn=>{frames.set(++index,fn);return index;},cancelAnimationFrame:key=>frames.delete(key)});
  const ctx={state:'running',currentTime:30,getOutputTimestamp:()=>({contextTime:time/1000})};
  const shape=()=>getElementById('lips').getAttribute('d');
  const tick=ms=>{
    time=ms;
    const callbacks=[...frames.values()];frames.clear();
    callbacks.forEach(fn=>fn(ms));
    return shape();
  };
  window.whaleFace.start({context:ctx},{startTime:1,cues:[[0,2],[200,6],[400,7],[600,21],[800,1],[1000,0]]});
  assert.equal(tick(800),'rest');
  const poses=[tick(1100),tick(1300),tick(1500)];
  assert.ok(!poses.includes('rest'));assert.equal(new Set(poses).size,3);
  assert.equal(tick(1700),'rest');
  assert.notEqual(tick(1900),'rest');
  assert.equal(tick(2400),'rest');
  window.whaleFace.stop();assert.equal(frames.size,0);
});
