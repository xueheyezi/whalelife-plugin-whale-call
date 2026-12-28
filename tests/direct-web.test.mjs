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
import {fakeSeed,tts} from './fake-seed.mjs';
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
  for(const path of ['/','/styles.css','/app.js','/worklet.js','/manifest.webmanifest','/icon.svg','/icon-192.png','/icon-512.png','/apple-touch-icon.png']){
    const res=await fetch(new URL(path,info.url));assert.equal(res.status,200);
    const csp=res.headers.get('content-security-policy');
    assert.ok(csp.includes("script-src 'self'")&&csp.includes("style-src 'self'"));
    assert.ok(!csp.includes('unsafe-inline')&&!csp.includes('unsafe-eval'));
    assert.equal(res.headers.get('cache-control'),'no-store');await res.arrayBuffer();
  }
  const html=await (await fetch(info.url)).text();
  assert.match(html,/<script defer src="\/app\.js"><\/script>/);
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
  assert.equal(manifest.orientation,'portrait');assert.equal(manifest.theme_color,'#137e89');
  assert.equal(manifest.background_color,'#eef6fa');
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
  for(const file of ['web-call/manifest.webmanifest','web-call/icon.svg','web-call/icon-192.png','web-call/icon-512.png','web-call/apple-touch-icon.png'])assert.ok(build.includes("'"+file+"'"));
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
test('optional headless Chrome: 390px portrait, fragment and manual pairing, buffer switch, fake audio, interrupt, hangup and no console errors',
  {skip:chromium?false:'WHALECALL_PLAYWRIGHT with installed Chromium not available'},async t=>{
    const f=await allowedLocal(t);let browser;
    try{
      browser=await chromium.launch({...(browserChannel?{channel:browserChannel}:{}),headless:true,
        args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
          '--autoplay-policy=no-user-gesture-required']});
      const context=await browser.newContext({permissions:['microphone'],viewport:{width:390,height:844}});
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
      await page.click('#mute');await delay(100);await page.click('#mute');
      assert.ok(f.seed.input.some(e=>e.type==='input_audio_buffer.append'&&Buffer.from(e.audio,'base64').every(b=>b===0)));
      f.seed.output('started',1);f.seed.output('delta',1,{delta:Buffer.from(pcm(12000)).toString('base64')});
      await page.waitForFunction(()=>document.querySelector('#hint').textContent.includes('听得到声音时'));
      await page.click('#interrupt');
      await until(()=>f.seed.input.some(e=>e.type==='response.cancel'));
      f.seed.send('response.canceled',{response_id:'r1'});
      await page.click('#commit');
      await until(()=>f.seed.input.some(e=>e.type==='input_audio_buffer.commit'));
      await page.click('#hangup');
      await page.waitForFunction(()=>document.querySelector('#state').textContent==='通话已结束');
      assert.ok(f.seed.input.some(e=>e.type==='session.close'));assert.equal(errors.length,0);
    }catch{throw Error('headless direct browser fixture failed');}
    finally{if(browser)await browser.close();}
  });
