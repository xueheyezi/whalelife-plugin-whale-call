/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {analyze} from '../scripts/wasapi.ts';

const cable=(name:string)=>[
  {name:name+' Input (VB-Audio Cable)',capture:0,render:2,rate:48000},
  {name:name+' Output (2- VB-Audio Cable)',capture:2,render:0,rate:48000},
];
test('WASAPI 扫描仅报告虚拟线路和默认格式，拒绝重名、反向、错频或不完整的配对',()=>{
  const [a,b]=cable('CABLE');
  const other=cable('CABLE-A');
  assert.equal(analyze([a,b,...other]).ok,true);
  for (const list of [[a],[a,b,b],[a,{...b,capture:0,render:2}],[a,{...b,rate:44100}]]) {
    const check=analyze([...other,...list,...cable('私人耳机')]);
    assert.equal(check.ok,false);
    assert.doesNotMatch(JSON.stringify(check),/私人耳机|VB-Audio/);
  }
});
