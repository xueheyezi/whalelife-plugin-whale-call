/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { diagnose } from '../src/diagnostics.ts';
import { inspectWasapi } from './wasapi.ts';

try {
  const result = await diagnose(AbortSignal.timeout(15000));
  for (const check of result.checks) console.log(check.ok ? '[通过]' : '[待核对]', check.name, check.detail);
  if (process.argv.includes('--wasapi')) {
    const report=await inspectWasapi();
    for (const line of report.details) console.log(line);
    if (!report.ok) process.exitCode=2;
  }
  console.log('没有启动 QQ 或打开音频流。真实通话尚未验证。');
  if (result.checks.some(check => !check.ok)) process.exitCode = 2;
} catch (error) {
  console.error(error instanceof Error ? error.message : '诊断失败');
  process.exitCode = 1;
}
