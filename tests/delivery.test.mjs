/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {delivery,defaults,Overlap,speakerId} from '../src/delivery.ts';
import {seedOptions,createSession,supportsMusic,validKey,parseCustomVoices} from '../src/seed.ts';
import {parsePersona,PersonaPlan} from '../src/persona.ts';
import {binding} from './persona-fixture.mjs';
import {Realtime} from '../src/realtime.ts';
import {fakeSeed,asr,sample} from './fake-seed.mjs';
import {until} from './fake-media.mjs';
import {bytes} from '../src/pcm.ts';

const balanced={tone:'vivi',speed:-4,loudness:0,normalize:true,interruption:'balanced'};
test('多音色库严格规范化名称、模型及数量，不将资料库发送给模型',()=>{
  const a={id:'S_fixture_alpha',label:'  合成音色甲  ',ttsModel:'doubao-seed-tts-3.0'};
  const b=Object.assign(Object.create(null),{id:'fixture_beta',label:'合成音色乙'});
  assert.deepEqual(parseCustomVoices([a,b]),[
    {id:a.id,label:'合成音色甲',ttsModel:'doubao-seed-tts-3.0'},{id:b.id,label:b.label}]);
  assert.deepEqual(parseCustomVoices([]),[]);
  const full=Array.from({length:32},(_,i)=>({id:'fixture_'+i,label:'演示 '+i}));
  assert.equal(parseCustomVoices(full).length,32);
  for(const bad of [null,{},[a,a],[...full,{id:'overflow',label:'额外'}],[{...a,id:'bad id'}],
    [{...a,ttsModel:'invalid'}],[{...a,apiKey:'fixture'}],[Object.create({id:'fixture',label:'测试'})],
    ...['','   ','https://example.invalid','编号 12345','api_key','token','密码','密钥','<不应保存>','控制\u202e字符','换\n行','海'.repeat(41)]
      .map(label=>[{...a,label}])])assert.throws(()=>parseCustomVoices(bad),/自定义音色库无效/);
  const opts=seedOptions({enabled:true,provider:'seeduplex',voice:b.id,customVoices:[a,b]},'fixture-voice-key-123456');
  assert.equal(opts.voice,b.id);assert.equal(Object.hasOwn(opts,'customVoices'),false);
  assert.ok(!JSON.stringify(createSession(opts.voice)).includes(a.id));
  assert.throws(()=>seedOptions({enabled:true,provider:'seeduplex',customVoices:[a,a]},'fixture-voice-key-123456'));
});
test('官方内置音色与唱歌兼容性按实际音色守卫，不误启复刻或 TTS3',()=>{
  for(const [tone,id] of [['vivi','zh_female_vv_jupiter_bigtts'],['xiaohe','zh_female_xiaohe_jupiter_bigtts'],
    ['yunzhou','zh_male_yunzhou_jupiter_bigtts'],['xiaotian','zh_male_xiaotian_jupiter_bigtts']]){
    assert.equal(delivery({...defaults,tone}).tone,tone);
    assert.equal(speakerId('S_fixture_clone',tone),id);
    assert.equal(supportsMusic('S_fixture_clone',tone,'doubao-seed-tts-3.0'),true);
    const packet=createSession('S_fixture_clone',undefined,{...defaults,tone},'doubao-seed-tts-3.0',{enableMusic:true});
    assert.equal(packet.extension.dialog.extra.enable_music,true);
    assert.equal(packet.extension.tts.extra.model_id,undefined);
  }
  for(const [voice,model,expected] of [['built_in_s2s',undefined,true],['S_fixture_clone',undefined,false],
    ['built_in_s2s','doubao-seed-tts-3.0',false],['S_fixture_clone','doubao-seed-tts-3.0',false]]){
    assert.equal(supportsMusic(voice,'configured',model),expected);
    const packet=createSession(voice,undefined,defaults,model,{enableMusic:true});
    assert.equal(packet.extension.dialog.extra.enable_music,expected);
    assert.equal(createSession(voice,undefined,defaults,model).extension.dialog.extra.enable_music,false);
  }
});
test('联网搜索必须显式开启、使用独立有效密钥，JSON 不容许嵌入密钥',()=>{
  const raw={enabled:true,provider:'seeduplex',voice:'fixture_voice'},key='fixture-voice-key-123456',
    search='fixture-search-key-123456';
  assert.equal(validKey(key),true);assert.equal(validKey('short'),false);assert.equal(validKey('x'.repeat(513)),false);
  assert.equal(validKey('x'.repeat(16)+' '),false);assert.equal(validKey(null),false);
  for(const type of ['web_custom_api','web_global_api']){
    const model=seedOptions({...raw,enableMusic:true,webSearch:{enabled:true,type}},key,search);
    assert.equal(model.webSearch.type,type);assert.ok(model.webSearch.apiKey===search);
    const extra=createSession(model.voice,undefined,model.delivery,model.ttsModel,model).extension.dialog.extra;
    assert.equal(extra.enable_music,true);assert.equal(extra.enable_volc_websearch,true);
    assert.equal(extra.volc_websearch_type,type);assert.ok(extra.volc_websearch_api_key===search);
  }
  assert.equal(seedOptions({...raw,webSearch:{enabled:true}},key,search).webSearch.type,'web_custom_api');
  for(const searchKey of [undefined,'short',key])assert.throws(()=>seedOptions({...raw,webSearch:{enabled:true}},key,searchKey));
  for(const webSearch of [{enabled:true,apiKey:search},{enabled:'true'},{enabled:true,type:'invalid'},null,[]]){
    assert.throws(()=>seedOptions({...raw,webSearch},key,search),e=>!e.message.includes(search));
  }
  assert.throws(()=>seedOptions({...raw,enableMusic:null},key));
  assert.equal(seedOptions({...raw,webSearch:{enabled:false}},key,search).webSearch,undefined);
  assert.equal(createSession('fixture_voice').extension.dialog.extra.volc_websearch_api_key,undefined);
});

test('审核档位只接受布尔值；旧配置不改变会话载荷',()=>{
  const raw={enabled:true,provider:'seeduplex'},key='fixture-audit-123456';
  for(const strictAudit of [undefined,true,false]){
    const opts=seedOptions(strictAudit===undefined?raw:{...raw,strictAudit},key);
    const extra=createSession(opts.voice,undefined,opts.delivery,opts.ttsModel,opts).extension.dialog.extra;
    assert.equal(Object.hasOwn(opts,'strictAudit'),strictAudit!==undefined);
    assert.equal(Object.hasOwn(extra,'strict_audit'),strictAudit!==undefined);
    assert.equal(extra.strict_audit,strictAudit);
  }
  for(const strictAudit of [null,'false','true',0,1,{},[]])
    assert.throws(()=>seedOptions({...raw,strictAudit},key),/语音设置无效/);
});
for(const strictAudit of [undefined,true,false])test('Realtime 审核档位环回：'+(strictAudit??'旧配置'),async t=>{
  const f=await fakeSeed(t),voice=new Realtime({...f.options,...(strictAudit===undefined?{}:{strictAudit})},
    {write:()=>false,clear:()=>true,pending:()=>0});
  t.after(()=>voice.stop());voice.start();await until(()=>voice.status().phase==='listening');
  const extra=f.events('session.create')[0].extension.dialog.extra;
  assert.equal(Object.hasOwn(extra,'strict_audit'),strictAudit!==undefined);assert.equal(extra.strict_audit,strictAudit);
  voice.stop();assert.equal(await voice.whenClosed(),true);
});
test('Realtime 将额外开关仅转发到本地模拟的会话建立数据',async t=>{
  const f=await fakeSeed(t),search='fixture-realtime-search-987654';
  const voice=new Realtime({...f.options,enableMusic:true,webSearch:{type:'web_custom_api',apiKey:search}},
    {write:()=>false,clear:()=>true,pending:()=>0});
  t.after(()=>voice.stop());
  voice.start();await until(()=>voice.status().phase==='listening');
  const extra=f.events('session.create')[0].extension.dialog.extra;
  assert.equal(extra.enable_music,true);assert.equal(extra.enable_volc_websearch,true);
  assert.equal(extra.volc_websearch_type,'web_custom_api');assert.ok(extra.volc_websearch_api_key===search);
  assert.ok(!JSON.stringify(voice.status()).includes(search));
  voice.stop();assert.equal(await voice.whenClosed(),true);
});
test('声音参数限于已支持音色及小幅调整，旧配置保留原始音色和立即打断',()=>{
  const cfg={enabled:true,provider:'seeduplex',voice:'explicit_voice'};
  const opts=seedOptions(cfg,'a'.repeat(32));
  const old=createSession(opts.voice,undefined,opts.delivery);
  assert.deepEqual(opts.delivery,defaults);
  assert.equal(old.session.audio.output.voice,cfg.voice);
  assert.equal(old.session.audio.output.speed,0);
  const chosen=seedOptions({...cfg,delivery:balanced},'a'.repeat(32));
  const init=createSession(chosen.voice,'用户指定的通话风格',chosen.delivery);
  assert.equal(init.session.audio.output.voice,'zh_female_vv_jupiter_bigtts');
  assert.equal(init.session.audio.output.speed,-4);
  assert.equal(init.extension.dialog.extra.enable_loudness_norm,true);
  assert.equal(init.extension.tts.extra.max_length_to_filter_parenthesis,60);
  assert.match(init.session.instructions,/通话风格/);
  assert.match(init.session.instructions,/停顿/);
  for (const patch of [{speed:26},{speed:-26},{loudness:-40},{speed:0.5},{interruption:'wrong'},
    {voice:'other'},{tone:'clone'},{normalize:1},{endpoint:'http://localhost/'},{instructions:'other'}]) {
    assert.throws(()=>delivery({...balanced,...patch}));
  }
  assert.throws(()=>delivery(null));
  const cloned=seedOptions({...cfg,voice:'S_test_clone_voice',ttsModel:'doubao-seed-tts-3.0',
    delivery:{...balanced,tone:'configured'}},'a'.repeat(32));
  const cloneInit=createSession(cloned.voice,undefined,cloned.delivery,cloned.ttsModel);
  assert.equal(cloneInit.session.audio.output.voice,'S_test_clone_voice');
  assert.equal(cloneInit.extension.tts.extra.model_id,'doubao-seed-tts-3.0');
  const fallbackInit=createSession(cloned.voice,undefined,{...balanced,tone:'vivi'},cloned.ttsModel);
  assert.equal(fallbackInit.session.audio.output.voice,'zh_female_vv_jupiter_bigtts');
  assert.equal(fallbackInit.extension.tts.extra.model_id,undefined);
  assert.throws(()=>seedOptions({...cfg,ttsModel:'invalid-model'},'a'.repeat(32)));
});

test('专属通话设定核对人格显示名，重命名后不能继续套用',async()=>{
  const p=parsePersona({...binding,enabled:true,matchName:'小潮',style:'轻声'},binding);
  let name='小潮';
  const plan=new PersonaPlan({personas:{list:()=>[{id:binding.personaId,name}]}},binding,p);
  const signal=new AbortController().signal;
  assert.ok((await plan.prepare(signal)).instructions.includes('轻声'));
  name='另一位';
  assert.equal(await plan.prepare(signal),undefined);
  assert.equal(plan.status().phase,'unavailable');
  assert.throws(()=>parsePersona({...binding,enabled:true,matchName:''},binding));
});

test('音量过渡平滑，遇到背压重试不叠加衰减，不改动原音频',()=>{
  const gate=new Overlap(()=>assert.fail());
  const original=Buffer.from(sample(8000,bytes),'base64');
  gate.begin('i');
  let retry;
  assert.equal(gate.write(original,pcm=>{retry=pcm;return false;}),false);
  gate.write(original,pcm=>{
    assert.deepEqual(pcm,retry);
    assert.ok(pcm.readInt16LE(0)>7900);
    assert.equal(pcm.readInt16LE(480),2000);
    return true;
  });
  gate.completed('i','嗯嗯。');
  gate.write(original,pcm=>{
    assert.ok(pcm.readInt16LE(0)<2100);
    assert.equal(pcm.readInt16LE(480),8000);
    return true;
  });
  assert.equal(original.readInt16LE(480),8000);
  assert.equal(gate.stats().acknowledgments,1);
});

async function stream(t) {
  const f=await fakeSeed(t);
  const output=[],notes=[];
  let clears=0;
  const voice=new Realtime({...f.options,delivery:balanced},{
    write:(pcm,ack)=>{output.push(pcm);ack?.(true);return true;},pending:()=>0,
    clear:()=>{clears++;return true;},
  },{instructions:'合成通话测试',remember:pair=>notes.push(pair)});
  t.after(()=>voice.stop());
  const status=()=>voice.status();
  voice.start();
  await until(()=>status().phase==='listening');
  f.send(asr+'started',{item_id:'i1'});
  f.send(asr+'completed',{item_id:'i1',transcript:'今天去哪里'});
  f.send('response.output_text.done',{question_id:'q1',response_id:'r1',text:'一起去看海'});
  f.output('started',1);
  f.output('delta',1,{delta:sample(6000,960*24)});
  await until(()=>output.length);
  f.send(asr+'started',{item_id:'i2'});
  return {...f,voice,status,clears:()=>clears,frames:output,notes};
}

test('短附和降低音量再恢复，保持上行和原回复记忆，附和不作为新问题',async t=>{
  const f=await stream(t);
  f.send(asr+'delta',{item_id:'i2',delta:'嗯'});
  await until(()=>f.frames.some(frame=>frame.readInt16LE(800)===1500));
  f.voice.capture(Buffer.alloc(bytes));
  f.send(asr+'completed',{item_id:'i2',transcript:'嗯嗯！'});
  f.output('done',1);
  await until(()=>f.frames.length===24 && f.times.length===1);
  assert.equal(f.frames.at(-1).readInt16LE(800),6000);
  assert.equal(f.status().acknowledgments,1);
  assert.equal(f.status().interruptions,0);
  assert.equal(f.clears(),0);
  assert.deepEqual(f.notes,[{user:'今天去哪里',assistant:'一起去看海'}]);
});

for(const [label,say] of [
  ['明确停下',f=>f.send(asr+'delta',{delta:'停'})],
  ['先附和再转折',f=>{f.send(asr+'delta',{delta:'嗯'});f.send(asr+'delta',{delta:'，但是'});}],
  ['只有终稿',f=>f.send(asr+'completed',{transcript:'嗯，等一下'})],
  ['疑问语调',f=>f.send(asr+'completed',{transcript:'嗯？'})],
  ['手动打断',f=>f.voice.interrupt()],
  ['没有转写超时',()=>{}],
]) test(label+'时立即或限时停播，旧回复不入记忆',async t=>{
  const f=await stream(t);
  await until(()=>f.status().evaluating);
  say(f);
  await until(()=>f.events('response.cancel').length===1,750);
  const length=f.frames.length;
  f.send('response.canceled');
  f.output('done',1);
  await delay(60);
  assert.equal(f.frames.length,length);
  assert.equal(f.clears(),1);
  assert.equal(f.status().evaluating,false);
  assert.equal(f.status().interruptions,1);
  assert.deepEqual(f.notes,[]);
});

test('识别失败可恢复，其他识别编号与迟到确认不能打断，退出后无残留回调',async t=>{
  const f=await stream(t);
  f.send(asr+'completed',{item_id:'older',transcript:'停'});
  f.send(asr+'failed',{item_id:'i2'});
  await delay(190);
  assert.equal(f.status().interruptions,0);
  assert.equal(f.status().evaluating,false);
  f.send(asr+'started',{item_id:'i3'});
  await until(()=>f.status().evaluating);
  f.voice.stop();
  await delay(200);
  assert.equal(f.clears(),1);
  assert.equal(f.events('response.cancel').length,0);
  assert.deepEqual(f.notes,[]);
});

test('云端主动取消不等待本地判断',async t=>{
  const f=await stream(t);
  f.send('response.canceled',{response_id:'r1'});
  await until(()=>f.clears()===1);
  await delay(180);
  assert.equal(f.events('response.cancel').length,0);
  assert.equal(f.status().evaluating,false);
  assert.equal(f.status().phase,'listening');
});

test('合成完成但仍有余音时，同一回复的云端取消仍会停播',async t=>{
  const f=await stream(t);
  f.output('done',1);
  f.send('response.canceled',{response_id:'r1'});
  await until(()=>f.clears()===1);
  const cut=f.frames.length;
  await delay(190);
  assert.equal(f.frames.length,cut);
  assert.deepEqual(f.notes,[]);
  assert.equal(f.events('response.cancel').length,0);
});

test('切到下一轮时撤销旧判断计时器，上一轮的取消不清空新回复',async t=>{
  const f=await stream(t);
  f.output('done',1);
  f.output('started',2);
  f.output('delta',2,{delta:sample(-6000,960*20)});
  f.send('response.canceled',{response_id:'r1'});
  await until(()=>f.frames.some(pcm=>pcm.readInt16LE(800)<0));
  await delay(200);
  assert.equal(f.status().evaluating,false);
  assert.equal(f.status().phase,'responding');
  assert.equal(f.events('response.cancel').length,0);
  assert.ok(f.frames.at(-1).readInt16LE(800)<-5500);
});
