/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {ManualDesk,deskActions,deskPreset,manualOptions} from '../src/manual.ts';
import {defaults} from '../src/delivery.ts';
import {createSession} from '../src/seed.ts';
import {confirmCloud} from '../scripts/manual-seed.mjs';
import {reportData} from '../scripts/manual-voice.mjs';

const preset={name:'测试鱼',style:'温和、简短，先听对方说完。',delivery:{...defaults,speed:-4}};
const config={enabled:true,toolsRoot:'C:/fake-only/voice',personaId:'fixture-persona',preset};
const key='dummy-ephemeral-key-for-desk';
const ready={speaker:'ready',mic:'ready',stable:true,otherCapture:false,otherPlayback:false};
const grant={scope:'hosted-call',key,peer:true,upload:true,paid:true,preset};
const privateFields=[key,preset.name,preset.style,config.personaId,'fake-only','DO_NOT_RETURN'];
function redacted(o) {
  const text=JSON.stringify(o);
  for(const word of privateFields) assert.equal(text.includes(word),false);
}
function fixture(matches=async()=>true) {
  const panels=[];
  const desk=new ManualDesk(manualOptions(config),matches,(root,input,signal,report)=>{
    const done=Promise.withResolvers();
    panels.push({root,input,signal,report,close:done.resolve});
    signal.addEventListener('abort',done.resolve,{once:true});
    return done.promise;
  });
  return {panels,desk};
}

test('手动模式默认关闭；配置只允许本机绝对路径、精简预设和白名单声音参数',()=>{
  for(const data of [undefined,null,{}, {enabled:false}]) assert.equal(manualOptions(data),null);
  assert.deepEqual(deskActions,['deskDrill','deskVoice','deskStop']);
  assert.deepEqual(deskPreset({name:preset.name,style:preset.style}).delivery,defaults);
  assert.equal(manualOptions(config).toolsRoot,'C:\\fake-only\\voice');
  for(const override of [{enabled:'yes'},{toolsRoot:'\\\\server\\share'},{toolsRoot:'C:/x/../y'},
    {toolsRoot:'relative'},{toolsRoot:'C:/ok;bad'},{personaId:''},{account:'no'},{key},
    ...[{name:' bad'},{name:''},{style:'https://example.invalid'},{style:''},{history:[]},{endpoint:'no'},
      {delivery:{...defaults,speed:26}},{delivery:{...defaults,url:'no'}}].map(x=>({preset:{...preset,...x}}))]) {
    assert.throws(()=>manualOptions({...config,...override}));
  }
});

test('实时模式需精确的人格核对；名称错、ID 错或宿主查询失败都不开窗',async()=>{
  for(const p of [{id:'other',name:preset.name},{id:config.personaId,name:preset.name+' '},null]){
    let checks=0;
    const {panels,desk}=fixture(async(id,name)=>{
      checks++;
      if(!p)throw Error('DO_NOT_RETURN');
      return id===p.id && name===p.name;
    });
    assert.equal(desk.act('deskVoice',desk.status().revision),true);
    await tick();
    assert.equal(checks,1);
    assert.equal(panels.length,0);
    assert.equal(desk.status().desk.phase,p?'mismatch':'failed');
    redacted(desk.status());
  }
});

test('旧版本、跨模式与重复点击不会多开窗口；打开、线路就绪都不表示已开始对话',async()=>{
  const {desk,panels}=fixture();
  const initial=desk.status().revision;
  for(const cmd of ['accept','dial','voiceStart','unknown']) assert.equal(desk.act(cmd,initial),false);
  assert.equal(desk.act('deskVoice','stale'),false);
  assert.equal(desk.act('deskVoice',initial),true);
  assert.equal(desk.act('deskVoice',initial),false);
  assert.equal(desk.act('deskDrill',desk.status().revision),false);
  await tick();
  assert.equal(panels.length,1);
  const panel=panels[0];
  assert.deepEqual(panel.input,preset);
  panel.report('dialogue-started');
  assert.equal(desk.status().desk.phase,'starting');
  panel.report('panel-ready');
  assert.equal(desk.status().desk.phase,'waiting');
  panel.report(JSON.stringify(ready));
  assert.equal(desk.status().desk.phase,'routed');
  panel.report('dialogue-started');
  assert.equal(desk.status().desk.phase,'running');
  panel.report('DO_NOT_RETURN');
  panel.report(JSON.stringify({phase:'finished',reason:'limit',played:85,interruptions:2,
    firstPacketMs:99,lastCut:{clearMs:0,resumeMs:42,raw:key},transcript:'DO_NOT_RETURN',preset}));
  assert.deepEqual(desk.status().desk.result,{played:85,interruptions:2,firstPacketMs:99,clearMs:0,resumeMs:42});
  redacted(desk.status());
  panel.close();await tick();
  assert.equal(desk.status().desk.phase,'finished');
  assert.notEqual(desk.status().revision,initial);
});

test('接续分段仅转发同名有限整数或 null，不泄露嵌套输入',async()=>{
  const {desk,panels}=fixture();desk.act('deskVoice',desk.status().revision);await tick();
  const p=panels[0];p.report('panel-ready');p.report(JSON.stringify(ready));p.report('dialogue-started');
  p.report(JSON.stringify({phase:'finished',reason:'limit',played:5,interruptions:1,localDuckMs:0,
    localAsrMs:null,asrPacketMs:{raw:key},packetPlayedMs:120001,nearVoicedMs:null,nearAsrMs:1200,
    localDiag:{frames:8,nullReason:'ok',raw:key},nearDiag:{frames:8,reason:'ok',raw:key},packetVoicedMs:20,other:key}));
  assert.deepEqual(desk.status().desk.result,{played:5,interruptions:1,localDuckMs:0,localAsrMs:null,
    nearVoicedMs:null,nearAsrMs:1200,packetVoicedMs:20});
  redacted(desk.status());p.close();
});

test('manual desk exposes only a bounded integer or null for the near-to-ASR estimate',async()=>{
  for(const value of [null,0,120000,-1,120001,1.25,true,'600',{raw:key}]) {
    const {desk,panels}=fixture();desk.act('deskVoice',desk.status().revision);await tick();
    const p=panels[0];p.report('panel-ready');
    p.report(JSON.stringify({phase:'finished',reason:'limit',played:0,interruptions:0,nearAsrMs:value,
      localDiag:{frames:9,raw:key},nearDiag:{frames:9,raw:key}}));
    const result=desk.status().desk.result;
    assert.deepEqual(result,[null,0,120000].includes(value)?{played:0,interruptions:0,nearAsrMs:value}:
      {played:0,interruptions:0});
    redacted(result);p.close();await tick();
  }
});

test('manual voice output exposes strictly filtered nearDiag only on a standalone finish',()=>{
  const nearDiag={reason:'gap',frames:9,near:4,tail:1,quiet:2,unknown:2,minDtMs:0,maxDtMs:120000,
    maxRms:32768,afterNearMs:null,raw:key};
  const {raw,...expected}=nearDiag;
  const data={phase:'finished',nearAsrMs:null,nearDiag};
  assert.deepEqual(reportData(data,false),{phase:'finished',nearAsrMs:null,nearDiag:expected});
  assert.deepEqual(reportData(data,true),{phase:'finished',nearAsrMs:null});
  assert.deepEqual(reportData({...data,phase:'listening'},false),{phase:'listening',nearAsrMs:null});
  const invalid={...data,nearDiag:{reason:key,frames:2**53,near:-1,tail:1.5,quiet:'2',unknown:true,
    minDtMs:-1,maxDtMs:120001,maxRms:32769,afterNearMs:{raw:key}}};
  assert.deepEqual(reportData(invalid,false),{phase:'finished',nearAsrMs:null});
  for(const reason of ['ok','none','no-near','tail-overflow','short-quiet','too-late','stale-capture','gap','unknown-reset','conflict'])
    assert.deepEqual(reportData({phase:'finished',nearDiag:{reason}},false),{phase:'finished',nearDiag:{reason}});
});

test('核对中停用不会迟到开窗；演练不读取人格，网页停止和宿主停用都撤销未开始的小窗',async()=>{
  const gate=Promise.withResolvers();
  const pending=fixture(()=>gate.promise);
  pending.desk.act('deskVoice',pending.desk.status().revision);
  pending.desk.close();gate.resolve(true);await tick();
  assert.equal(pending.panels.length,0);
  assert.deepEqual(pending.desk.status().actions,[]);
  for(const how of ['web','disable']){
    let checks=0;
    const {desk,panels}=fixture(async()=>{checks++;return false});
    const old=desk.status().revision;
    desk.act('deskDrill',old);
    const p=panels[0];p.report('panel-ready');
    assert.equal(checks,0);assert.equal(p.input,null);
    assert.equal(desk.act('deskStop',old),false);
    if(how==='web') assert.equal(desk.act('deskStop',desk.status().revision),true);
    else desk.close();
    assert.equal(p.signal.aborted,true);
    p.report('dialogue-started');await tick();
    redacted(desk.status());
    assert.deepEqual(desk.status().actions,how==='web'?['deskDrill','deskVoice']:[]);
  }
});

test('宿主管道只准一帧，复验预设后生成一次性模型参数；EOF 或任意后续字节即撤销',async()=>{
  for(const stop of ['extra','end']){
    const pipe=new PassThrough(),ctl=new AbortController();
    const pending=confirmCloud(pipe,ctl,500,'hosted');
    const wire=Buffer.from(JSON.stringify(grant)+'\n');
    pipe.write(wire.subarray(0,wire.length-8));pipe.write(wire.subarray(wire.length-8));
    const {model,prepared}=await pending; // inspect only; never open the transport
    assert.equal(prepared.remember,undefined);
    const packet=createSession(model.voice,prepared.instructions,model.delivery);
    assert.ok(packet.session.instructions.includes(preset.name));
    assert.ok(packet.session.instructions.includes(preset.style));
    assert.equal(packet.session.audio.output.speed,-4);
    assert.ok(!JSON.stringify(packet).includes(key));
    if(stop==='extra')pipe.write('x');else pipe.end();
    await tick();assert.equal(ctl.signal.aborted,true);
    pipe.destroy();
  }
});

test('宿主、独立通话、自检与样音授权不通用；拼接、越界和附加数据均拒绝',async()=>{
  const direct={peer:true,upload:true,paid:true,key};
  const probe={probe:true,paid:true,key},sample={sample:true,paid:true,key};
  const invalid=[
    ...[direct,probe,sample,{...grant,scope:'call'},{...grant,paid:false},{...grant,upload:false},
      {...grant,peer:false},{...grant,endpoint:'no'},{...grant,key:'short'},
      {...grant,preset:{...preset,history:[]}}, {...grant,preset:{...preset,style:'https://example.invalid'}},
      {...grant,preset:{...preset,delivery:{...defaults,endpoint:'no'}}}].map(v=>['hosted',JSON.stringify(v)+'\n']),
    ...['call','sample','probe','other'].map(mode=>[mode,JSON.stringify(grant)+'\n']),
    ['hosted',JSON.stringify(grant)+'\n!'], ['hosted','x'.repeat(8193)]
  ];
  for(const [scope,line] of invalid){
    const pipe=new PassThrough(),ctl=new AbortController();
    const pending=confirmCloud(pipe,ctl,500,scope);
    pipe.write(line);
    await assert.rejects(pending,e=>e.message==='未获得本次通话授权');
    assert.ok(ctl.signal.aborted);pipe.destroy();
  }
});
