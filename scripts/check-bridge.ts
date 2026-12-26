/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { readFile } from 'node:fs/promises';
import { checkBridge } from '../src/bridge.ts';

const file = process.env.WHALECALL_BRIDGE_TOKEN_FILE;
const selfId = process.env.WHALECALL_SELF_ID;
if (!file || !selfId) {
  console.error('请先设置 WHALECALL_BRIDGE_TOKEN_FILE 和 WHALECALL_SELF_ID。未连接控制桥。');
  process.exitCode = 1;
} else {
  try {
    const token = await readFile(file, 'utf8').then(data => data.trim(), () => '');
    const { supported } = await checkBridge({ token, selfId });
    console.log('账号及启动标识一致。控制桥报告支持的私聊操作：', supported.join('、') || '无');
    console.log('仅查询了能力，未执行通话操作，音频未验证。');
    if (supported.length < 4) process.exitCode = 2;
  } catch (error) {
    console.error(error instanceof Error ? error.message : '桥接检查失败');
    process.exitCode = 1;
  }
}
