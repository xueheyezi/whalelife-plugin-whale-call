/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { measureEcho } from '../tests/synthetic.ts';

const result = await measureEcho();
console.log('48 kHz 单声道，20 ms 帧，合成回声延迟 80 ms。仅统计本机 DSP，不含 QQ、网络、设备或模型。');
console.table(result);
if (!Number.isFinite(result.reductionDb) || result.reductionDb < 12 || result.nearGainDb < -6) process.exitCode = 1;
