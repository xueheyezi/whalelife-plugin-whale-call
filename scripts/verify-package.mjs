/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const PLUGIN_ID = 'whale-call';
const STABLE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_HEADER_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 1000;

const ALLOWED_WASM = 'node_modules/@ennuicastr/webrtcaec3.js/dist/webrtcaec3-0.3.0.wasm';
const FORBIDDEN_DIRS = new Set([
  'data', 'config', '.git', '.github', 'tests', 'logs', 'backups', 'coverage', 'runtime', 'memory', 'dist', 'tools',
]);
const FORBIDDEN_EXT = /\.(?:key|token|pem|pfx|p12|ppk|jks|kdbx|env|log|sqlite3?|db|exe|dll|node|wlpkg\.gz|tsbuildinfo|wav|pcm|flac|ogg|mp3|m4a)$/i;
const FORBIDDEN_NAME = /^(?:credentials?|cookies?|secrets?|tokens?)(?:\.(?:json|txt|ya?ml|sqlite3?|db))?$|^(?:id_rsa|id_ecdsa|id_ed25519)$/i;
const TEXT_EXT = /\.(?:[cm]?[jt]s|json|ya?ml|html?|css|md|ps1|py|txt|webmanifest|svg)$/i;

const SECRET_CHECKS = [
  ['private key header', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['OpenAI-style key', /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{30,}\b/],
  ['local absolute path', /[A-Za-z]:\\(?:Users|大肥鱼|codex|AI|comfyui)(?:\\|$)|(?<![A-Za-z0-9._:-])\/(?:Users|home)\/[A-Za-z0-9._-]+/i],
  ['private identifier', /S_5qnz|web_01b7|DEBUG-fc01/i],
];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function parseArgs(argv) {
  let file = '', dist = '', version = '', id = PLUGIN_ID;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dist' && argv[i + 1]) dist = resolve(argv[++i]);
    else if (arg === '--version' && argv[i + 1]) version = argv[++i];
    else if (arg === '--id' && argv[i + 1]) id = argv[++i];
    else if (!arg.startsWith('--') && !file) file = resolve(arg);
    else throw new Error(`未知或无效参数：${arg}`);
  }
  if (!file) throw new Error('用法：node scripts/verify-package.mjs <包路径.wlpkg.gz> [--dist <dist目录>] [--version <期望版本>] [--id whale-call]');
  return { file, dist, version, id };
}

function checkManifest(text, expectedId, expectedVersion, issues) {
  const fields = new Map();
  let hasSubItems = false;
  let inSub = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (inSub && line.startsWith('-')) { hasSubItems = true; continue; }
    inSub = false;
    const match = /^([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const value = match[2].trim();
    if (key === 'sub') {
      if (value && value !== '[]') hasSubItems = true;
      else if (!value) inSub = true;
    }
    fields.set(key, value.replace(/^["'](.*)["']$/, '$1'));
  }
  const actualId = fields.get('id');
  const actualVersion = fields.get('version');
  const apiVersion = fields.get('apiVersion');
  if (actualId !== expectedId) issues.push(`plugin.yaml id=${actualId ?? '(缺失)'}，期望 ${expectedId}`);
  if (!actualVersion || !STABLE_VERSION.test(actualVersion)) issues.push(`plugin.yaml version 无效：${actualVersion ?? '(缺失)'}`);
  else if (expectedVersion && actualVersion !== expectedVersion) issues.push(`plugin.yaml version=${actualVersion}，期望 ${expectedVersion}`);
  if (apiVersion !== '1.0.0') issues.push(`plugin.yaml apiVersion=${apiVersion ?? '(缺失)'}，期望 "1.0.0"`);
  if (hasSubItems) issues.push('plugin.yaml 声明了非空 sub 子插件列表');
  return { id: actualId, version: actualVersion };
}

function checkPathPolicy(relPath, issues) {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('..') || /[\x00-\x1f]/.test(relPath)) {
    issues.push(`非法文件路径：${relPath}`);
    return;
  }
  const parts = relPath.split('/');
  const base = parts.at(-1);
  if (parts.some((p) => !p || p.startsWith('.'))) issues.push(`包含隐藏路径段：${relPath}`);
  if (FORBIDDEN_DIRS.has(parts[0].toLowerCase())) issues.push(`包含禁止顶层目录：${relPath}`);
  if (FORBIDDEN_NAME.test(base)) issues.push(`包含禁止文件名：${relPath}`);
  if (FORBIDDEN_EXT.test(base)) issues.push(`包含禁止扩展名：${relPath}`);
  if (/\.(?:wasm|so(?:\.\d+)*|dylib)$/i.test(base) && relPath !== ALLOWED_WASM) {
    issues.push(`包含未授权原生二进制：${relPath}`);
  }
}

async function collectDist(root) {
  const map = new Map();
  async function walk(prefix) {
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(root, rel);
      const st = await lstat(full);
      if (st.isSymbolicLink()) throw new Error(`dist 目录包含符号链接：${rel}`);
      if (entry.isDirectory()) await walk(rel);
      else if (entry.isFile()) {
        const bytes = await readFile(full);
        map.set(rel, { size: bytes.length, sha256: sha256(bytes) });
      }
    }
  }
  await walk('');
  return map;
}

const args = parseArgs(process.argv.slice(2));
const st = await lstat(args.file);
if (!st.isFile() || st.isSymbolicLink()) throw new Error(`不是普通文件：${args.file}`);
if (st.size < 1 || st.size > MAX_COMPRESSED_BYTES) throw new Error(`压缩包大小超出范围：${st.size}`);

const compressed = await readFile(args.file);
const raw = gunzipSync(compressed, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
const newline = raw.indexOf(0x0a);
if (newline <= 0 || newline > MAX_HEADER_BYTES) throw new Error('发行包缺少合法清单头行');

const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw.subarray(0, newline)));
if (!header || header.format !== 1 || !Array.isArray(header.files) || header.files.length < 1 || header.files.length > MAX_FILES) {
  throw new Error('发行包清单 format 或 files 无效');
}

const issues = [];
const actual = new Map();
let offset = newline + 1;
let payloadBytes = 0;

for (const entry of header.files) {
  if (!entry || typeof entry.path !== 'string' || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
      typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
    issues.push(`清单条目无效：${JSON.stringify(entry)}`);
    continue;
  }
  if (actual.has(entry.path)) {
    issues.push(`清单存在重复路径：${entry.path}`);
    continue;
  }
  checkPathPolicy(entry.path, issues);
  if (offset + entry.size > raw.length) {
    issues.push(`发行包载荷被截断：${entry.path}`);
    break;
  }
  const bytes = raw.subarray(offset, offset + entry.size);
  offset += entry.size;
  payloadBytes += entry.size;
  const digest = sha256(bytes);
  if (digest !== entry.sha256) issues.push(`文件摘要不匹配：${entry.path}`);
  actual.set(entry.path, { size: entry.size, sha256: digest, bytes });

  if (TEXT_EXT.test(entry.path)) {
    let text = '';
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      issues.push(`文本文件非合法 UTF-8：${entry.path}`);
    }
    if (text) {
      for (const [label, pattern] of SECRET_CHECKS) {
        if (pattern.test(text)) issues.push(`命中${label}：${entry.path}`);
      }
    }
  }
}

if (offset !== raw.length) issues.push(`清单载荷末尾存在多余字节：${raw.length - offset}`);

let manifestInfo = { id: '', version: '' };
if (!actual.has('plugin.yaml')) issues.push('缺少 plugin.yaml');
else manifestInfo = checkManifest(actual.get('plugin.yaml').bytes.toString('utf8'), args.id, args.version, issues);
if (!actual.has('index.ts')) issues.push('缺少 index.ts');

for (const legal of ['LICENSE', 'LICENSE-ADDITIONAL', 'APACHE-2.0.txt', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md']) {
  if (!actual.has(legal)) issues.push(`缺少法律文件：${legal}`);
}

let verifiedAgainst = 'release-archive';
if (args.dist) {
  verifiedAgainst = 'dist';
  const expected = await collectDist(args.dist);
  for (const [path, info] of expected) {
    const got = actual.get(path);
    if (!got) issues.push(`发行包缺少 dist 文件：${path}`);
    else if (got.size !== info.size || got.sha256 !== info.sha256) issues.push(`发行包与 dist 内容不一致：${path}`);
  }
  for (const path of actual.keys()) {
    if (!expected.has(path)) issues.push(`发行包多出 dist 之外文件：${path}`);
  }
}

if (issues.length) {
  console.error(`发行包校验失败（${issues.length} 项）：\n- ${issues.join('\n- ')}`);
  process.exit(1);
}

console.log(JSON.stringify({
  ok: true,
  id: manifestInfo.id,
  version: manifestInfo.version,
  file: args.file,
  compressedBytes: compressed.length,
  compressedSha256: sha256(compressed),
  payloadBytes,
  fileCount: actual.size,
  verifiedAgainst,
}, null, 2));
