/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import WebRtcAec3 from '@ennuicastr/webrtcaec3.js';

export const format = { sampleRate:48000, channels:1, encoding:'pcm_s16le' } as const;
export const frameMs = 20;
export const samples = format.sampleRate * frameMs / 1000;
export const bytes = samples * 2;
const block = samples / 2; // AEC3 uses 10 ms render/capture pairs.

export function rmsDb(pcm: Buffer) {
  let energy = 0;
  for (let i=0; i<pcm.length; i+=2) energy += (pcm.readInt16LE(i)/32768) ** 2;
  return Math.round(10 * Math.log10(Math.max(1e-9, energy / (pcm.length/2))));
}

let loaded: ReturnType<typeof WebRtcAec3> | undefined;
export async function createEchoFilter() {
  const { AEC3 } = await (loaded ??= WebRtcAec3());
  const core = new AEC3(format.sampleRate, 1, 1);
  const render = [new Float32Array(block)];
  const capture = [new Float32Array(block)];
  const output = [new Float32Array(block)];
  let disposed = false;

  return {
    process(input: Buffer, reference?: Buffer) {
      if (disposed || input.length !== bytes || (reference && reference.length !== bytes)) {
        throw Error('回声处理器或帧长无效');
      }
      const result = Buffer.alloc(bytes);
      for (let offset = 0; offset < samples; offset += block) {
        for (let i=0; i<block; i++) {
          render[0][i] = reference ? reference.readInt16LE((offset+i)*2)/32768 : 0;
          capture[0][i] = input.readInt16LE((offset+i)*2)/32768;
        }
        core.analyze(render);
        core.process(output, capture);
        for (let i=0; i<block; i++) {
          const sample = Math.round(output[0][i] * 32768);
          result.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), (offset+i)*2);
        }
      }
      return result;
    },
    close() {
      if (disposed) return;
      disposed = true;
      core.free();
      for (const channel of [render, capture, output]) channel[0].fill(0);
    },
  };
}

export type EchoFilter = Awaited<ReturnType<typeof createEchoFilter>>;

// A short low-level, non-musical sweep. Only generated after an explicit test action.
export function probeFrame(frame: number) {
  const pcm = Buffer.alloc(bytes);
  for (let i=0; i<samples; i++) {
    const t = (frame*samples + i) / format.sampleRate;
    const fade = Math.max(0, Math.min(1, t/.025, (.4-t)/.025));
    pcm.writeInt16LE(Math.round(3000*fade*Math.sin(2*Math.PI*(450*t+500*t*t))),i*2);
  }
  return pcm;
}
