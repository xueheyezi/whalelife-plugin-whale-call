/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { bytes, rmsDb } from '../src/pcm.ts';
import { Microphone, Speaker } from '../src/resample.ts';

function signal(rate:number, hz:number, length:number) {
  const buf=Buffer.alloc(length*2);
  for(let i=0;i<length;i++) buf.writeInt16LE(Math.round(Math.sin(2*Math.PI*i*hz/rate)*20000),2*i);
  return buf;
}

test('上行每帧 640 字节，保留通话频带并滤除折叠噪声',()=>{
  for (const hz of [1000,5500,8300,12000]) {
    const mic=new Microphone();
    const frame=signal(48000,hz,960);
    mic.convert(frame);
    const out=mic.convert(frame);
    assert.equal(out.length,640);
    if(hz>8000) assert.ok(rmsDb(out)<-55);
    else assert.ok(Math.abs(rmsDb(frame)-rmsDb(out))<1);
  }
  assert.throws(()=>new Microphone().convert(Buffer.alloc(100)));
});

test('24 kHz 回放跨帧连续，逐字节分包和整包结果一致，末帧补齐',()=>{
  const input=signal(24000,440,480*4+155);
  const expected=new Speaker().push(input,true);
  const speaker=new Speaker();
  const frames=[...input].flatMap(byte=>speaker.push(Buffer.from([byte])));
  frames.push(...speaker.push(Buffer.alloc(0),true));
  assert.deepEqual(frames,expected);
  assert.equal(frames.length,5);
  assert.ok(frames.every(buf=>buf.length===bytes));
  const full=Buffer.concat(frames);
  const reference=signal(48000,440,input.length);
  for(let i=100;i<reference.length-100;i+=2) {
    assert.ok(Math.abs(full.readInt16LE(i)-reference.readInt16LE(i))<6);
  }
  assert.equal(full.readInt16LE(full.length-2),0);
  assert.throws(()=>new Speaker().push(Buffer.alloc(3),true));
});

test('下行完整帧的最后一个采样点可播放，结束后不额外插入一帧',()=>{
  const data=Buffer.alloc(960);
  data.writeInt16LE(20000,958);
  const frames=new Speaker().push(data,true);
  assert.equal(frames.length,1);
  assert.ok(frames[0].readInt16LE(1916)>15000);
});
