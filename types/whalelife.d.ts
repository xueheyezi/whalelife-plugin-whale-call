/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// Build-time subset. The host integration test also checks against the host's public entry.
import type { IncomingMessage, ServerResponse } from 'node:http';
type Handler = (req: IncomingMessage, res: ServerResponse, context: { signal: AbortSignal }) => unknown;
export interface SessionBackgroundInput {
  sessionId: string;
  persona: string;
  key: string;
  parts: readonly string[];
  author?: 'persona' | 'plugin';
  origin?: { platform?: string; action?: string };
  occurred_at?: string;
}
export interface SessionBackgroundReceipt {
  id: string;
  recordIds: string[];
  duplicate: boolean;
}
export interface Context {
  readonly signal: AbortSignal;
  config: {
    read(file: string): Promise<unknown>;
    save<T>(file: string, value: T): Promise<void>;
  };
  effect<T extends () => void>(setup: () => T): T;
  personas: { list(): { id: string; name: string }[] };
  sessions: {
    appendContext?(input: SessionBackgroundInput): Promise<SessionBackgroundReceipt>;
    list(): Promise<{ id: string; name?: string }[]>;
    context(id:string, persona:string):Promise<{id:string;persona:string;policy:{history_enabled:boolean};available_messages:number}>;
  };
  memory: {
    readSession(id:string,limit?:number):Promise<Record<string,unknown>[]>;
    readDocument<T=unknown>(id:string,key:string):Promise<{revision:string|null;data:T|null}>;
    saveDocument<T=unknown>(id:string,input:{key:string;revision:string|null;data:T}):Promise<{revision:string|null;data:T|null}>;
    recordExperience(id:string,input:{event_id:string;outcome:'succeeded';text:string;occurred_at:string;
      origin:{platform:string;action:string}}):Promise<unknown>;
  };
  web: {
    page(path: string, handler: Handler, entry?: { title: string; settings?: boolean }): () => void;
    api(path: string, handler: Handler): () => void;
  };
}
