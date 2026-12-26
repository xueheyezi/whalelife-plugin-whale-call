/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// Build-time subset. The host integration test also checks against the host's public entry.
import type { IncomingMessage, ServerResponse } from 'node:http';
type Handler = (req: IncomingMessage, res: ServerResponse, context: { signal: AbortSignal }) => unknown;
export interface Context {
  readonly signal: AbortSignal;
  config: {
    read(file: string): Promise<unknown>;
    save<T>(file: string, value: T): Promise<void>;
  };
  effect<T extends () => void>(setup: () => T): T;
  personas: { list(): { id: string }[] };
  sessions: { list(): Promise<{ id: string }[]> };
  web: {
    page(path: string, handler: Handler, entry?: { title: string; settings?: boolean }): () => void;
    api(path: string, handler: Handler): () => void;
  };
}
