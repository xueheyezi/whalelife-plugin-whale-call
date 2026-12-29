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
export interface ToolSession {
  id?: string;
  permission: 'off' | 'ask' | 'full';
  signal?: AbortSignal;
  personaId?: string;
  channel?: string;
  account?: string;
  peer?: string;
  readonly transientContext?: boolean;
  readonly contextScope?: 'isolated' | 'task';
}
export interface TransientToolOutput<Content = unknown, Receipt = unknown> {
  content: Content;
  receipt: Receipt | null;
}
export interface VoiceTransientInput {
  sessionId?:string; persona?:string; text:string; permission?:'off'|'ask'|'full';
  origin?:{platform?:string;action?:string}; signal?:AbortSignal;
  beforeRun?:()=>boolean|Promise<boolean>;
  context?:{mode:'isolated';tools?:readonly string[]};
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
    readonly isolatedContext?:true;
    enqueueTransient?(input:VoiceTransientInput & {priority?:number;key?:string}):Promise<string>;
    runTransient?(input:VoiceTransientInput):Promise<string>;
    appendContext?(input: SessionBackgroundInput): Promise<SessionBackgroundReceipt>;
    list(): Promise<{ id: string; name?: string }[]>;
    context(id:string, persona:string):Promise<{id:string;persona:string;policy:{history_enabled:boolean;include_facts?:boolean;history_scope?:'persona'|'session'};available_messages:number}>;
  };
  memory: {
    readSession(id:string,limit?:number,beforeId?:string):Promise<Record<string,unknown>[]>;
    readFacts?():Promise<string[]>;
    localFacts?(id:string):Promise<{text:string}>;
    search?(id:string,query:string):Promise<{items:Record<string,unknown>[]}>;
    readDocument<T=unknown>(id:string,key:string):Promise<{revision:string|null;data:T|null}>;
    saveDocument<T=unknown>(id:string,input:{key:string;revision:string|null;data:T}):Promise<{revision:string|null;data:T|null}>;
    recordExperience(id:string,input:{event_id:string;outcome:'succeeded';text:string;occurred_at:string;
      origin:{platform:string;action:string}}):Promise<unknown>;
  };
  tools?: {
    list?():{type:'function';function:{name:string;description:string;parameters:Record<string,unknown>}}[];
    call?<Result = unknown>(name: string, args: unknown, session: ToolSession, callId?: string): Promise<{ ok: true; result: Result } | { ok: false; result: string }>;
    registerTransient<Arguments = Record<string, unknown>, Content = unknown, Receipt = unknown>(tool: {
      name: string; description: string; schema: Record<string, unknown>; danger?: 'safe' | 'ask' | 'full';
      origin?: { platform?: string; action?: string };
      run(args: Arguments, session: ToolSession): TransientToolOutput<Content, Receipt> | Promise<TransientToolOutput<Content, Receipt>>;
    }): () => void;
  };
  web: {
    page(path: string, handler: Handler, entry?: { title: string; settings?: boolean }): () => void;
    api(path: string, handler: Handler): () => void;
  };
}
