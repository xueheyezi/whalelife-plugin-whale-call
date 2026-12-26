/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { bytes, createEchoFilter, samples } from '../src/pcm.ts';

// Deterministic, independently excited bands for the far-end reference and near-end speech surrogate.
export async function measureEcho() {
  const filter = await createEchoFilter();
  let seed = 13579;
  function noise() {
    seed = (Math.imul(seed,1664525)+1013904223) >>> 0;
    return seed / 2147483648 - 1;
  }
  const delay = Array.from({length:4},()=>Buffer.alloc(bytes));
  let echo = 0, residual = 0, near = 0, kept = 0, x = 0, y = 0;
  const timings: number[] = [];
  try {
    for (let frame=0; frame<500; frame++) {
      const input = Buffer.alloc(bytes), reference = Buffer.alloc(bytes);
      const delayed = delay.shift()!;
      for (let i=0; i<samples; i++) {
        x = .8*x + noise()*4500;
        y = .65*y + noise()*4200;
        reference.writeInt16LE(Math.round(x),i*2);
        const leak = .4*delayed.readInt16LE(i*2);
        input.writeInt16LE(Math.round(leak+(frame>=350 ? y : 0)),i*2);
        if (frame>=200 && frame<350) echo += leak*leak;
        if (frame>=400) near += y*y;
      }
      delay.push(reference);
      const start = performance.now();
      const output = filter.process(input,reference);
      if (frame>=50) timings.push(performance.now()-start);
      for (let i=0; i<samples; i++) {
        const v = output.readInt16LE(i*2);
        if (frame>=200 && frame<350) residual += v*v;
        if (frame>=400) kept += v*v;
      }
    }
  } finally { filter.close(); }
  timings.sort((a,b)=>a-b);
  return {
    reductionDb: +((10*Math.log10(echo/Math.max(1,residual))).toFixed(1)),
    nearGainDb: +((10*Math.log10(kept/near)).toFixed(1)),
    processMedianMs: +timings[Math.floor(timings.length*.5)].toFixed(3),
    processP95Ms: +timings[Math.floor(timings.length*.95)].toFixed(3),
  };
}
