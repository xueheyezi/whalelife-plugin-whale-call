/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context } from 'whalelife';
import { readFile } from 'node:fs/promises';
import { diagnose } from './src/diagnostics.ts';

export async function apply(ctx: Context) {
  const html = await readFile(new URL('./page.html', import.meta.url), { signal: ctx.signal });
  const base = '/plugins/whale-call/';
  let busy = false;
  ctx.web.page(base + 'settings', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  }, { title: '鲸语 · 通话环境', settings: true });

  ctx.web.api(base + 'diagnose', async (req, res, { signal }) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
      return send(400, { error: '检查无需提交数据。' });
    }
    if (busy) return send(409, { error: '检查正在进行，请稍后再试。' });
    busy = true;
    const active = AbortSignal.any([signal, ctx.signal]);
    try {
      const report = await diagnose(active);
      if (!active.aborted) send(200, report);
    } catch {
      if (!active.aborted) send(503, { error: '未能完成检查，请核对 Windows x64 和设备查询权限。' });
    } finally {
      busy = false;
    }
  });
}
