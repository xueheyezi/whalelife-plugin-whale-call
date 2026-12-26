/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profile, assess, diagnose, type Inventory } from '../src/diagnostics.ts';

const base: Inventory = { versions: [profile.version], hash: profile.hash.toUpperCase(), endpoints: [] };
const line = (name: string) => [
  { name: name + ' Input (VB-Audio)', direction: 'render' as const },
  { name: name + ' Output (VB-Audio)', direction: 'capture' as const },
];

test('版本与校验值必须同时匹配，缺失或歧义都不能通过', () => {
  assert.equal(assess(base).component, 'matched');
  assert.equal(assess({ ...base, versions: [] }).component, 'unknown');
  assert.equal(assess({ ...base, versions: [profile.version, '9.9.37-00000'] }).component, 'version-mismatch');
  assert.equal(assess({ ...base, versions: ['9.9.37-00000'] }).component, 'version-mismatch');
  assert.equal(assess({ ...base, hash: null }).component, 'missing');
  assert.equal(assess({ ...base, hash: '0'.repeat(64) }).component, 'hash-mismatch');
});

test('虚拟线按同名配对，去重并过滤残缺、反向及无关设备', () => {
  const one = line('CABLE');
  const two = line('Hi-Fi Cable');
  const endpoints = [...one, ...one, two[0], { ...two[1], direction: 'render' as const },
    line('CABLE-A')[1], ...line('私人设备')];
  assert.equal(assess({ ...base, endpoints }).pairs, 1);
  assert.equal(assess({ ...base, endpoints: null }).pairs, null);
  assert.equal(assess(base).pairs, 0);
  const result = assess({ ...base, endpoints: [...endpoints, ...two] });
  assert.equal(result.pairs, 2);
  assert.ok(result.checks.slice(0,2).every(check => check.ok));
  assert.equal(result.callVerified, false);
  assert.doesNotMatch(JSON.stringify(result), /私人设备|VB-Audio/);
});

test('按默认端口分开报告，只接受独占本机的监听，不推断通话已验证',()=>{
  const listeners=[6110,6111,6120].map(port=>({port,local:true}));
  const good=assess({...base,listeners});
  assert.deepEqual(good.checks.slice(2).map(c=>c.ok),[true,true,true]);
  assert.equal(good.callVerified,false);
  const bad=assess({...base,listeners:[listeners[0],{port:6110,local:false},listeners[2]]});
  assert.deepEqual(bad.checks.slice(2).map(c=>c.ok),[false,false,true]);
  assert.ok(assess({...base,listeners:null}).checks.slice(2).every(c=>!c.ok));
  assert.equal(assess({...base,endpoints:line('CABLE').map(e=>({...e,name:e.name.replace('VB-Audio','Other')}))}).pairs,0);
});

test('宿主取消检查后不再调起系统程序', async () => {
  await assert.rejects(diagnose(AbortSignal.abort()), { name: 'AbortError' });
});
