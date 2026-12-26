/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { TestContext } from 'node:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export async function temporaryDirectory(t: TestContext) {
  const parent = resolve('.artifacts', 'tests');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'host-'));
  t.after(async () => {
    if (dirname(resolve(root)) !== parent) throw Error('临时目录越界');
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}
