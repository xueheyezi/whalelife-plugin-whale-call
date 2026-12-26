/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';

function fixture(){
  const b=Buffer.alloc(44+32000);
  b.write('RIFF'); b.writeUInt32LE(b.length-8,4); b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16); b.writeUInt16LE(1,20); b.writeUInt16LE(1,22);
  b.writeUInt32LE(16000,24); b.writeUInt32LE(32000,28);
  b.writeUInt16LE(2,32); b.writeUInt16LE(16,34); b.write('data',36); b.writeUInt32LE(32000,40);
  b.writeInt16LE(14000,44+1600);
  b.writeInt16LE(-13000,44+21000);
  return b;
}

if(process.env.WHALECALL_PLAYWRIGHT) test('手机端测量页在断网小屏上读取合成 WAV，分开统计、去重与清除', {timeout:20000},async()=>{
  const {chromium}=await import(pathToFileURL(process.env.WHALECALL_PLAYWRIGHT).href);
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage({viewport:{width:365,height:810},offline:true});
    const errors=[],requests=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>requests.push(request.url()));
    page.setDefaultTimeout(4000);
    const url=new URL('../tools/latency.html',import.meta.url).href;
    await page.goto(url);
    await page.click('#demo');
    assert.equal(await page.textContent('#gap'),'550 ms');
    assert.ok(await page.isDisabled('#save'));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const open=buffer=>page.setInputFiles('#file',{name:'private.wav',mimeType:'audio/wav',buffer});
    await open(fixture());
    await page.getByText(/已读取 1000 ms/).waitFor();
    assert.doesNotMatch(await page.textContent('body'),/private\.wav/);
    const width=(await page.locator('#wave').boundingBox()).width;
    for(const part of [.2,.7]) await page.locator('#wave').click({position:{x:Math.round(part*width),y:65}});
    assert.ok(Math.abs(parseInt(await page.textContent('#gap'))-500)<6);
    await page.fill('#a','200');await page.fill('#b','700');await page.click('#zoom');
    assert.equal(await page.textContent('#left'),'75 ms');
    await page.click('#save');
    assert.ok(await page.isDisabled('#save'));
    await page.fill('#b','800');await page.click('#save');
    assert.match(await page.textContent('#summary'),/2 次 · 中位数 550 ms/);
    await page.selectOption('#mode','stop');
    assert.match(await page.textContent('#summary'),/0 次/);
    await page.fill('#a','400');await page.fill('#b','100');
    assert.ok(await page.isDisabled('#save'));
    await page.fill('#b','1001');
    assert.ok(await page.isDisabled('#save'));
    await page.fill('#b','500');await page.click('#save');
    assert.match(await page.textContent('#summary'),/1 次 · 中位数 100 ms/);
    await page.click('#undo');
    await open(Buffer.from('invalid'));
    await page.getByText(/未能读取/).waitFor();
    assert.ok(await page.isDisabled('#a'));
    await page.selectOption('#mode','reply');
    assert.match(await page.textContent('#summary'),/2 次/);
    await page.click('#reset');
    assert.match(await page.textContent('#summary'),/0 次/);
    assert.deepEqual(requests,[url]);
    assert.deepEqual(errors,[]);
  }finally{await browser.close()}
});
