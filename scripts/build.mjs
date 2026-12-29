/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { copyFile, mkdir, readdir, readFile, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = ['index.ts', 'plugin.yaml', 'page.html', 'src/diagnostics.ts',
  'src/control.ts', 'src/bridge.ts', 'src/media.ts', 'src/pcm.ts', 'src/routes.ts',
  'src/resample.ts', 'src/reply-start.ts', 'src/realtime.ts', 'src/seed.ts',
  'src/persona.ts', 'src/played.ts', 'src/playback.ts', 'src/delivery.ts', 'src/local-speech.ts',
  'src/direct-session.ts', 'src/direct-tools.ts', 'src/direct-server.ts', 'src/direct-persona.ts', 'src/direct-host.ts', 'src/setup.ts',
  'src/manual.ts','src/manual-win.ts','scripts/cable-check.mjs','scripts/manual-seed.mjs',
  'scripts/manual-voice.mjs','scripts/call-panel.py','scripts/qq-routes.ps1',
  'scripts/voice-launch.ps1','scripts/voice-start.ps1','scripts/voice-sample.mjs',
  'scripts/direct-voice.mjs','scripts/direct-panel.py',
  'web-call/index.html','web-call/styles.css','web-call/app.js','web-call/worklet.js',
  'web-call/day.webp','web-call/night.webp','web-call/face.js','web-call/viseme.js',
  'web-call/manifest.webmanifest','web-call/icon.svg','web-call/icon-192.png','web-call/icon-512.png','web-call/apple-touch-icon.png',
  ...['package.json','LICENSE','index.js','wrapper.mjs','browser.js',
    ...['buffer-util','constants','event-target','extension','limiter','permessage-deflate','receiver',
      'sender','stream','subprotocol','validation','websocket-server','websocket'].map(n=>'lib/'+n+'.js')
  ].map(file=>'node_modules/ws/'+file),
  ...['package.json','license.js','dist/webrtcaec3.types.d.ts','dist/webrtcaec3-0.3.0.js',
    'dist/webrtcaec3-0.3.0.wasm','dist/webrtcaec3-0.3.0.wasm.js'
  ].map(file=>'node_modules/@ennuicastr/webrtcaec3.js/'+file),
  'LICENSE', 'LICENSE-ADDITIONAL', 'APACHE-2.0.txt', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md'];
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const manifest = await readFile(join(root, 'plugin.yaml'), 'utf8');
if (!manifest.split(/\r?\n/).includes('version: ' + version)) throw Error('清单与包版本不一致');
export const output = join(root, 'dist', 'whale-call');
const directories = new Set([dirname(output),output]);
for (const file of files) {
  let dir=output;
  for (const name of file.split('/').slice(0,-1)) {
    dir=join(dir,name);
    directories.add(dir);
  }
}
for (const dir of directories) {
  await mkdir(dir, { recursive: true });
  if ((await lstat(dir)).isSymbolicLink()) throw Error('拒绝写入链接目录');
}
for (const entry of await readdir(output, { recursive: true, withFileTypes: true })) {
  const path = join(entry.parentPath, entry.name);
  if (entry.isDirectory() && directories.has(path)) continue;
  if (!entry.isFile() || !files.some(file => join(output, file) === path)) {
    throw Error('产物目录包含非发布文件，已停止构建以保留原文件。');
  }
}
for (const file of files) await copyFile(join(root, file), join(output, file));
console.log('已构建 dist/whale-call · ' + version);
