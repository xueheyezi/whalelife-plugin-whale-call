/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PLUGIN_ID = 'whale-call';
const DUMMY_KEY = 'dummy-selftest-voice-key-1234567890';
const LOCAL_BASE = /http:\/\/127\.0\.0\.1:(\d+)\//;
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const verifyScript = join(repoRoot, 'scripts', 'verify-package.mjs');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tail = (text, limit = 1200) => (text.length <= limit ? text : text.slice(-limit));

function parseArgs(argv) {
  const opts = { whalelife: '', assetUrl: '', iconUrl: '', version: '', sizeBytes: 0, sha256: '', playwright: '', report: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (!next) throw new Error(`参数缺少值：${flag}`);
    if (flag === '--whalelife') opts.whalelife = resolve(next);
    else if (flag === '--asset-url') opts.assetUrl = next;
    else if (flag === '--icon-url') opts.iconUrl = next;
    else if (flag === '--version') opts.version = next;
    else if (flag === '--size-bytes') opts.sizeBytes = Number(next);
    else if (flag === '--sha256') opts.sha256 = next.toLowerCase();
    else if (flag === '--playwright') opts.playwright = resolve(next);
    else if (flag === '--report') opts.report = resolve(next);
    else throw new Error(`未知参数：${flag}`);
    i += 1;
  }
  if (!opts.whalelife || !opts.assetUrl || !opts.version || !Number.isSafeInteger(opts.sizeBytes) ||
      opts.sizeBytes < 1 || !/^[a-f0-9]{64}$/.test(opts.sha256)) {
    throw new Error('用法：node scripts/trial-selftest.mjs --whalelife <dir> --asset-url <url> --version <ver> --size-bytes <n> --sha256 <hex> [--icon-url <url>] [--playwright <path>] [--report <path>]');
  }
  return opts;
}

async function listDir(dir) {
  try {
    return (await readdir(dir)).sort();
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

async function waitFor(fn, timeoutMs, label) {
  const started = Date.now();
  for (;;) {
    const result = await fn();
    if (result !== undefined) return result;
    if (Date.now() - started > timeoutMs) throw new Error(`等待${label}超时`);
    await sleep(100);
  }
}

async function loginLocal(base) {
  const res = await fetch(new URL('api/login', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: '' }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`本地控制台登录失败：HTTP ${res.status} ${tail(text, 400)}`);
  const lines = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  const cookie = lines.map((line) => line.split(';')[0]).filter(Boolean).join('; ');
  if (!cookie) throw new Error('本地控制台登录未返回 cookie');
  return cookie;
}

async function fetchJson(base, path, cookie, init = {}) {
  const headers = { cookie, ...(init.headers ?? {}) };
  if (init.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
  const res = await fetch(new URL(path.replace(/^\//, ''), base), {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: res.status, ok: res.ok, text, json };
}

function buildDraftCatalog(baseCatalog, opts, overrideSha) {
  const catalog = structuredClone(baseCatalog);
  if (!Array.isArray(catalog.community)) throw new Error('catalog.json 缺少 community 数组');
  catalog.community = catalog.community.filter((entry) => entry?.id !== PLUGIN_ID);
  const sha = overrideSha ?? opts.sha256;
  const targets = [
    { platform: 'win32', arch: 'x64' },
    { platform: 'linux', arch: 'x64' },
    { platform: 'linux', arch: 'arm64' },
  ];
  catalog.community.push({
    id: PLUGIN_ID,
    name: '鲸语 · WhaleCall',
    author: 'xueheyezi',
    description: '低延迟实时语音对话插件，支持浏览器/手机 PWA 直连、人格音色绑定与可选 QQ 模式。默认关闭，使用直连语音需自备豆包实时语音 API Key。',
    repository: 'https://github.com/xueheyezi/whalelife-plugin-whale-call',
    installation: `https://github.com/xueheyezi/whalelife-plugin-whale-call/blob/v${opts.version}/README.md`,
    feedback: 'https://github.com/xueheyezi/whalelife-plugin-whale-call/issues',
    dependencies: [],
    verifiedReleases: targets.map(({ platform, arch }) => ({
      version: opts.version,
      hostRange: '0.1.40',
      platform,
      arch,
      assetUrl: opts.assetUrl,
      sizeBytes: opts.sizeBytes,
      sha256: sha,
      dependencies: {},
    })),
  });
  return catalog;
}

async function runCoreChecks(base, cookie, expectedVersion, opts) {
  const statusRes = await fetchJson(base, 'api/status', cookie);
  assert.equal(statusRes.status, 200, 'api/status 应为 200');
  const plugin = statusRes.json?.plugins?.find((p) => p.id === PLUGIN_ID);
  assert.ok(plugin, 'status.plugins 中应包含 whale-call');
  assert.equal(plugin.status, 'active');
  assert.equal(plugin.enabled, true);
  assert.equal(plugin.version, expectedVersion);
  const pageMeta = statusRes.json?.pluginPages?.find((p) => p.owner === PLUGIN_ID && p.settings === true);
  assert.equal(pageMeta?.path, '/plugins/whale-call/settings');

  // Default safe state
  const htmlRes = await fetch(new URL('plugins/whale-call/settings', base), {
    headers: { cookie },
    signal: AbortSignal.timeout(20_000),
  });
  const html = await htmlRes.text();
  assert.equal(htmlRes.status, 200, 'settings HTML 应为 200');
  assert.ok(html.includes('鲸语') && html.includes('id="setupSave"'), '设置页缺少核心标记');

  const state0 = await fetchJson(base, 'plugins/whale-call/state', cookie, { method: 'POST' });
  assert.equal(state0.status, 200);
  assert.equal(state0.json?.phase, 'disabled', '默认状态必须为 disabled');

  // Empty body POST for setup-view
  const view0 = await fetchJson(base, 'plugins/whale-call/setup-view', cookie, {
    method: 'POST',
    headers: { 'x-whale-call': 'control' },
  });
  assert.equal(view0.status, 200, `setup-view 失败：${tail(view0.text, 400)}`);
  assert.equal(view0.json?.available, true);
  assert.equal(view0.json?.hasVoiceKey, false);
  assert.equal(view0.json?.hasWebSearchKey, false);
  assert.equal(view0.json?.direct?.enabled, false);
  assert.equal(view0.json?.direct?.toolBridge, 'off');
  assert.equal(view0.json?.direct?.allowChatInvite, false);

  let personas = view0.json?.personas ?? [];
  let sessions = view0.json?.sessions ?? [];
  if (!personas.length) throw new Error('隔离宿主缺少可用人格');
  if (!sessions.length) {
    const created = await fetchJson(base, 'api/session/current', cookie, {
      method: 'POST',
      body: { create: true },
    });
    assert.ok(created.ok, `创建临时会话失败：HTTP ${created.status} ${tail(created.text, 300)}`);
    const view1 = await fetchJson(base, 'plugins/whale-call/setup-view', cookie, {
      method: 'POST',
      headers: { 'x-whale-call': 'control' },
    });
    assert.equal(view1.status, 200);
    sessions = view1.json?.sessions ?? [];
    assert.ok(sessions.length > 0, '创建会话后仍无可用会话');
    view0.json = view1.json;
  }

  // Save direct config with synthetic key and verify secret non-echo
  const saveBody = {
    revision: view0.json.revision,
    enabled: true,
    personaId: personas[0].id,
    sessionId: sessions[0].id,
    port: 6135,
    maxSeconds: 180,
    publicOrigin: '',
    style: '说话轻快温柔。',
    background: '',
    recentPairs: 0,
    rememberCalls: false,
    shareWithChat: false,
    eotMode: 'client',
    bargeIn: true,
    allowChatInvite: false,
    toolBridge: 'safe',
    voice: 'zh_female_vv_jupiter_bigtts',
    ttsModel: '',
    delivery: view0.json.realtime.delivery,
    enableMusic: false,
    expressiveness: 'vivid',
    strictAudit: true,
    webSearch: { enabled: false, type: 'web_custom_api' },
    customVoices: [{ id: 'S_mock_selftest_01', label: '测试音色', ttsModel: 'doubao-seed-tts-3.0' }],
    voiceKey: DUMMY_KEY,
  };
  const saved = await fetchJson(base, 'plugins/whale-call/setup-save', cookie, {
    method: 'POST',
    headers: { 'x-whale-call': 'control' },
    body: saveBody,
  });
  assert.equal(saved.status, 200, `setup-save 失败：${tail(saved.text, 500)}`);
  assert.equal(saved.json?.ok, true);
  assert.equal(saved.json?.state?.phase, 'direct');
  assert.equal(saved.json?.state?.direct?.phase, 'idle');
  assert.equal(saved.json?.state?.direct?.toolBridge, 'safe');
  assert.equal(saved.json?.state?.direct?.toolBridgeAvailable, true);
  assert.equal(saved.json?.setup?.hasVoiceKey, true);
  assert.equal(saved.json?.setup?.direct?.expressiveness, 'vivid');
  assert.equal(saved.json?.setup?.realtime?.customVoices?.length, 1);
  assert.ok(!JSON.stringify(saved.json.state).includes(DUMMY_KEY), 'state 不得回显密钥');
  assert.ok(!JSON.stringify(saved.json.setup).includes(DUMMY_KEY), 'setup 不得回显密钥');

  // Optional headless Chrome desktop/mobile viewport check
  let browserCheck = { tested: false };
  if (opts.playwright) {
    const pw = await import(pathToFileURL(opts.playwright).href);
    const chromium = pw.chromium ?? pw.default?.chromium;
    const browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: [
        '--disable-background-networking', '--disable-sync', '--disable-component-update',
        '--no-first-run', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      ],
    });
    const viewports = {};
    try {
      for (const vp of [{ name: 'desktop', width: 1440, height: 1000 }, { name: 'mobile', width: 390, height: 844 }]) {
        const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (err) => errors.push(`pageerror:${err.message}`));
        page.on('console', (msg) => {
          if (msg.type() === 'error') errors.push(`console:${msg.text()}`);
        });
        await page.route('**/*', (route) => {
          const url = route.request().url();
          if (url.startsWith(base)) return route.continue();
          return route.abort();
        });
        const parsedCookies = cookie.split('; ').filter(Boolean).map((entry) => {
          const eq = entry.indexOf('=');
          return { name: entry.slice(0, eq), value: entry.slice(eq + 1), url: base };
        });
        await ctx.addCookies(parsedCookies);
        await page.goto(new URL('plugins/whale-call/settings', base).href, { waitUntil: 'networkidle' });
        await page.waitForFunction(() => !!document.querySelector('#setupSave') && !document.querySelector('#setupReload')?.disabled, { timeout: 10_000 });
        await page.evaluate(() => {
          const box = document.querySelector('#setupBox');
          if (box && !box.hidden) box.open = true;
        });
        const layout = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          setupOpen: Boolean(document.querySelector('#setupBox')?.open),
          textLen: document.body.innerText.length,
        }));
        assert.ok(layout.scrollWidth <= layout.innerWidth + 1, `${vp.name} 横向溢出：${layout.scrollWidth} > ${layout.innerWidth}`);
        assert.equal(errors.length, 0, `${vp.name} 页面报错：${errors.join('; ')}`);
        viewports[vp.name] = { width: vp.width, height: vp.height, scrollWidth: layout.scrollWidth, errors: 0 };
        await ctx.close();
      }
      browserCheck = { tested: true, passed: true, viewports };
    } finally {
      await browser.close();
    }
  }

  // Stop / host isolation / start
  const stopRes = await fetchJson(base, 'api/plugin', cookie, {
    method: 'POST',
    body: { id: PLUGIN_ID, action: 'stop' },
  });
  assert.equal(stopRes.json?.ok, true, `停用失败：${tail(stopRes.text, 300)}`);
  await waitFor(async () => {
    const s = await fetchJson(base, 'api/status', cookie);
    const p = s.json?.plugins?.find((x) => x.id === PLUGIN_ID);
    return p?.status === 'stopped' ? p : undefined;
  }, 30_000, '插件停用');
  assert.equal((await fetch(new URL('plugins/whale-call/settings', base), { headers: { cookie } })).status, 404);
  assert.equal((await fetch(new URL('plugins/whale-call/state', base), { method: 'POST', headers: { cookie } })).status, 404);
  assert.equal((await fetch(base, { headers: { cookie } })).status, 200);
  assert.equal((await fetchJson(base, 'api/status', cookie)).status, 200);

  const startRes = await fetchJson(base, 'api/plugin', cookie, {
    method: 'POST',
    body: { id: PLUGIN_ID, action: 'start' },
  });
  assert.equal(startRes.json?.ok, true, `重新启用失败：${tail(startRes.text, 300)}`);
  await waitFor(async () => {
    const s = await fetchJson(base, 'api/status', cookie);
    const p = s.json?.plugins?.find((x) => x.id === PLUGIN_ID);
    return p?.status === 'active' && p.version === expectedVersion ? p : undefined;
  }, 30_000, '插件恢复启用');

  const stateAfter = await fetchJson(base, 'plugins/whale-call/state', cookie, { method: 'POST' });
  assert.equal(stateAfter.status, 200);
  assert.equal(stateAfter.json?.phase, 'direct');
  assert.equal(stateAfter.json?.direct?.toolBridge, 'safe');
  const viewAfter = await fetchJson(base, 'plugins/whale-call/setup-view', cookie, {
    method: 'POST',
    headers: { 'x-whale-call': 'control' },
  });
  assert.equal(viewAfter.status, 200);
  assert.equal(viewAfter.json?.hasVoiceKey, true);
  assert.equal(viewAfter.json?.direct?.expressiveness, 'vivid');
  assert.ok(!JSON.stringify(viewAfter.json).includes(DUMMY_KEY));

  return { defaultDisabled: true, saveAndNoSecretEcho: true, browserCheck, stopIsolationAndRestartPlugin: true };
}

async function finishTrial(child, ready) {
  if (child.exitCode !== null) return child.exitCode;
  const exited = new Promise((r) => child.once('exit', (code) => r(code)));
  if (ready) {
    child.stdin.write('\n');
    const res = await Promise.race([exited, sleep(30_000).then(() => 'timeout')]);
    if (res === 'timeout') { child.kill(); return exited; }
    return res;
  }
  child.kill();
  return exited;
}

const opts = parseArgs(process.argv.slice(2));
const workBase = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'whale-call-selftest-')));
const trialsDir = join(opts.whalelife, '.artifacts', 'community-trials');
const trialScript = join(opts.whalelife, 'tools', 'trial-community-package.mjs');
const report = {
  ok: false,
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  version: opts.version,
  assetUrl: opts.assetUrl,
  sizeBytes: opts.sizeBytes,
  sha256: opts.sha256,
  checks: {},
};

try {
  // 1. Download public Release asset and verify bytes, sha256, internal manifest & privacy
  const res = await fetch(opts.assetUrl, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`下载正式附件失败：HTTP ${res.status}`);
  const pkgBytes = Buffer.from(await res.arrayBuffer());
  assert.equal(pkgBytes.length, opts.sizeBytes, `下载字节数不匹配：${pkgBytes.length} !== ${opts.sizeBytes}`);
  const actualSha = sha256(pkgBytes);
  assert.equal(actualSha, opts.sha256, `下载 SHA-256 不匹配：${actualSha} !== ${opts.sha256}`);
  const downloadedPath = join(workBase, `whale-call-${opts.version}.wlpkg.gz`);
  await writeFile(downloadedPath, pkgBytes);

  const verifyOut = await execFileAsync(process.execPath, [verifyScript, downloadedPath, '--version', opts.version]);
  const verifyJson = JSON.parse(verifyOut.stdout);
  assert.equal(verifyJson.ok, true);

  // Truncated negative check
  const truncPath = join(workBase, 'truncated.wlpkg.gz');
  await writeFile(truncPath, pkgBytes.subarray(0, Math.max(16, pkgBytes.length - 64)));
  let truncRejected = false;
  try {
    await execFileAsync(process.execPath, [verifyScript, truncPath, '--version', opts.version]);
  } catch {
    truncRejected = true;
  }
  assert.equal(truncRejected, true, '截断包必须被 verify-package.mjs 拒绝');
  report.checks.archive = { ok: true, fileCount: verifyJson.fileCount, payloadBytes: verifyJson.payloadBytes, truncatedRejected: true };

  // Optional public icon check
  if (opts.iconUrl) {
    const iconRes = await fetch(opts.iconUrl, { signal: AbortSignal.timeout(30_000) });
    if (!iconRes.ok) throw new Error(`下载公开图标失败：HTTP ${iconRes.status}`);
    const iconBytes = Buffer.from(await iconRes.arrayBuffer());
    assert.ok(iconBytes.length >= 24 && iconBytes.length <= 1024 * 1024, `图标大小超限：${iconBytes.length}`);
    assert.equal(iconBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', '图标不是有效 PNG');
    const width = iconBytes.readUInt32BE(16);
    const height = iconBytes.readUInt32BE(20);
    assert.ok(width > 0 && height > 0 && width <= 1024 && height <= 1024, `图标尺寸超限：${width}x${height}`);
    assert.equal(width, 512, `图标宽度非 512：${width}`);
    assert.equal(height, 512, `图标高度非 512：${height}`);
    assert.equal(iconBytes.length, 434669, `图标字节数不匹配：${iconBytes.length}`);
    report.checks.icon = { ok: true, bytes: iconBytes.length, width, height, sha256: sha256(iconBytes) };
  }

  // 2. Build local draft catalog
  const baseCatalog = JSON.parse(await readFile(join(opts.whalelife, 'market', 'catalog.json'), 'utf8'));
  const draftPath = join(workBase, 'draft-catalog.json');
  await writeFile(draftPath, JSON.stringify(buildDraftCatalog(baseCatalog, opts), null, 2));

  // 3. Install plan check (dry run)
  const planOut = await execFileAsync(process.execPath, [trialScript, draftPath, PLUGIN_ID, opts.version], {
    cwd: opts.whalelife,
    timeout: 180_000,
  });
  const plan = JSON.parse(planOut.stdout);
  assert.equal(plan.id, PLUGIN_ID);
  assert.equal(plan.version, opts.version);
  assert.equal(plan.steps?.length, 1, `期望安装计划 1 步，实际 ${plan.steps?.length}`);
  report.checks.plan = { ok: true, steps: plan.steps };

  // 4. Wrong SHA-256 negative test and zero leftover check
  await mkdir(trialsDir, { recursive: true });
  const beforeBad = new Set(await listDir(trialsDir));
  const badSha = (opts.sha256.endsWith('0') ? '1' : '0');
  const badDraftPath = join(workBase, 'bad-catalog.json');
  await writeFile(badDraftPath, JSON.stringify(buildDraftCatalog(baseCatalog, opts, opts.sha256.slice(0, -1) + badSha), null, 2));
  let badFailed = false;
  let badMsg = '';
  try {
    await execFileAsync(process.execPath, [trialScript, badDraftPath, PLUGIN_ID, opts.version, '--install'], {
      cwd: opts.whalelife,
      timeout: 180_000,
    });
  } catch (err) {
    badFailed = true;
    badMsg = `${err.stderr ?? ''}\n${err.stdout ?? ''}`;
  }
  assert.equal(badFailed, true, '错误 SHA-256 必须安装失败');
  assert.match(badMsg, /SHA-256|摘要|校验/i, `错误信息未体现摘要校验失败：${tail(badMsg, 400)}`);
  const afterBad = (await listDir(trialsDir)).filter((x) => !beforeBad.has(x));
  assert.equal(afterBad.length, 0, `负向试装留下残留目录：${afterBad.join(', ')}`);
  report.checks.negativeSha256 = { ok: true, leftover: 0 };

  // 5. Real CLI install + serve + core workflow + restart persistence
  const beforeRun = new Set(await listDir(trialsDir));
  const child = spawn(process.execPath, [trialScript, draftPath, PLUGIN_ID, opts.version, '--install', '--serve'], {
    cwd: opts.whalelife,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '', ready = false, base = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });

  const restartCopy = join(workBase, 'restart-copy');
  let exitCode = null;
  try {
    base = await waitFor(async () => {
      const m = LOCAL_BASE.exec(stdout);
      if (m) return m[0];
      if (child.exitCode !== null) throw new Error(`试装进程提前退出（${child.exitCode}）：${tail(stderr || stdout)}`);
      return undefined;
    }, 300_000, '临时实例就绪');
    ready = true;

    const cookie = await loginLocal(base);
    const core = await runCoreChecks(base, cookie, opts.version, opts);
    report.checks.core = core;

    const createdDirs = (await listDir(trialsDir)).filter((x) => !beforeRun.has(x));
    assert.equal(createdDirs.length, 1, `期望唯一临时实例目录，实际 ${createdDirs.join(', ')}`);
    const liveTrialDir = join(trialsDir, createdDirs[0]);
    const stDir = await lstat(liveTrialDir);
    assert.ok(stDir.isDirectory() && !stDir.isSymbolicLink());
    await cp(liveTrialDir, restartCopy, { recursive: true });
  } finally {
    exitCode = await finishTrial(child, ready);
  }
  assert.equal(exitCode, 0, `trial-community-package.mjs 退出码非 0：${exitCode}\n${tail(stderr || stdout, 500)}`);
  const leftover = (await listDir(trialsDir)).filter((x) => !beforeRun.has(x));
  assert.equal(leftover.length, 0, `试装结束留下残留目录：${leftover.join(', ')}`);
  report.checks.trialCleanup = { ok: true, exitCode, leftover: 0 };

  // Restart copied instance directly with WhaleLife boot()
  const prevCwd = process.cwd();
  let app;
  try {
    process.chdir(restartCopy);
    const { boot } = await import(pathToFileURL(join(opts.whalelife, 'core', 'index.ts')).href);
    app = await boot(restartCopy);
    const addr = app.web.server.address();
    const restartBase = `http://127.0.0.1:${addr.port}/`;
    const cookie = await loginLocal(restartBase);
    await waitFor(async () => {
      const s = await fetchJson(restartBase, 'api/status', cookie);
      const p = s.json?.plugins?.find((x) => x.id === PLUGIN_ID);
      return p?.status === 'active' && p.version === opts.version ? p : undefined;
    }, 30_000, '重启后插件自动启用');
    const state = await fetchJson(restartBase, 'plugins/whale-call/state', cookie, { method: 'POST' });
    assert.equal(state.status, 200);
    assert.equal(state.json?.phase, 'direct');
    assert.equal(state.json?.direct?.toolBridge, 'safe');
    const view = await fetchJson(restartBase, 'plugins/whale-call/setup-view', cookie, {
      method: 'POST',
      headers: { 'x-whale-call': 'control' },
    });
    assert.equal(view.status, 200);
    assert.equal(view.json?.hasVoiceKey, true);
    assert.equal(view.json?.direct?.expressiveness, 'vivid');
    assert.equal(view.json?.realtime?.customVoices?.length, 1);
    assert.equal(view.json?.realtime?.customVoices?.[0]?.id, 'S_mock_selftest_01');
    assert.ok(!JSON.stringify(view.json).includes(DUMMY_KEY));
    report.checks.restartPersistence = { ok: true };
  } finally {
    try { if (app) await app.close(); }
    finally { process.chdir(prevCwd); }
  }

  report.ok = true;
} finally {
  if (opts.report) {
    await mkdir(dirname(opts.report), { recursive: true });
    await writeFile(opts.report, JSON.stringify(report, null, 2));
  }
  const actualBase = await realpath(workBase).catch(() => null);
  if (actualBase && actualBase === await realpath(workBase)) {
    await rm(workBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

console.log(JSON.stringify(report, null, 2));
