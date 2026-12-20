// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import type { KernelJobLeaseAssertion } from '@mn/kernel';
import type { EnterpriseWecomNotices } from './enterprise-wecom-notices.js';
import { EnterpriseError } from '@mn/enterprise-services';
import type { EnterpriseWecomIngress } from './enterprise-wecom-ingress.js';
import type { EnterpriseWecomRegistry, WecomConnectionLease } from './enterprise-wecom-registry.js';

export interface WecomSocket extends EventTarget {
  readonly readyState: number;
  send(raw: string): void;
  close(): void;
}
type Scope = Awaited<ReturnType<EnterpriseWecomRegistry['credentialScope']>>;
export type WecomCredentialLookup = (scope: Scope) => Promise<string>;
const endpoint = 'wss://openws.work.weixin.qq.com';
const valid = (v: unknown): v is string => typeof v === 'string' && /^[^\u0000-\u0020\u007f]{1,200}$/u.test(v);
const failure = (code: string) => new EnterpriseError(code, 503);
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const scopeFields = ['tenantId', 'workspaceId', 'connectionId', 'corpId', 'botId', 'credentialRef'] as const;
const keyFor = (scope: Scope) => JSON.stringify([...scopeFields.map(field => scope[field]), scope.credentialVersion]);

/** Private operator configuration. A reference from an HTTP request never names an environment variable. */
export function wecomEnvironment(bindings: unknown, env: NodeJS.ProcessEnv): WecomCredentialLookup {
  if (!Array.isArray(bindings) || !bindings.length || bindings.length > 256) throw failure('WECOM_BINDINGS_INVALID');
  const entries = new Map<string, string>();
  const names = new Set<string>();
  for (const value of bindings) {
    if (!object(value) || Object.keys(value).length !== scopeFields.length + 2
        || !scopeFields.every(field => Object.hasOwn(value, field) && valid(value[field]))
        || typeof value.credentialVersion !== 'number' || !Number.isSafeInteger(value.credentialVersion)
        || value.credentialVersion < 1 || typeof value.secretEnv !== 'string'
        || !/^MN_WECOM_[A-Z0-9_]{1,100}$/u.test(value.secretEnv)) throw failure('WECOM_BINDINGS_INVALID');
    const key = keyFor(value as Scope);
    if (entries.has(key) || names.has(value.secretEnv)) throw failure('WECOM_DUPLICATE_BINDING');
    entries.set(key, value.secretEnv);
    names.add(value.secretEnv);
  }
  return async scope => {
    const name = entries.get(keyFor(scope));
    if (!name || !Object.hasOwn(env, name) || !valid(env[name])) throw failure('WECOM_CREDENTIAL_UNAVAILABLE');
    return env[name]!;
  };
}

export type DeliverApprovedNotice = (id: string, lease: KernelJobLeaseAssertion) => Promise<unknown>;
export interface ConnectionOptions {
  readonly notices?: { service: EnterpriseWecomNotices; bind: (deliver: DeliverApprovedNotice) => () => void };
  readonly registry: EnterpriseWecomRegistry;
  readonly ingress: EnterpriseWecomIngress;
  readonly lookup: WecomCredentialLookup;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly connectionId: string;
  readonly lease: WecomConnectionLease;
  readonly signal: AbortSignal;
  /** Trusted injection for local protocol tests. Never read from connection settings. */
  readonly open?: () => WecomSocket;
  readonly heartbeatMs?: number;
  readonly timeoutMs?: number;
}

class AuthenticatedMessages extends EventTarget {
  readyState = 1;
  receive(data: string) {
    if (this.readyState === 1) this.dispatchEvent(Object.assign(new Event('message'), { data }));
  }
  close() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

export async function connectWecom(options: ConnectionOptions): Promise<void> {
  const { signal, registry, ingress, tenantId, workspaceId, connectionId, lookup } = options;
  const lease = structuredClone(options.lease);
  const verify = () => registry.assertLease(tenantId, workspaceId, connectionId, lease);
  const timeout = options.timeoutMs ?? 10000, interval = options.heartbeatMs ?? 30000;
  if (signal.aborted) return;
  const scope = await registry.credentialScope(tenantId, workspaceId, connectionId, lease);
  if (signal.aborted) return;
  let secret: string;
  const reading = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  let cancelled!: () => void;
  try {
    const cancel = new Promise<never>((_, reject) => {
      cancelled = () => reject(failure('WECOM_CREDENTIAL_UNAVAILABLE'));
      reading.addEventListener('abort', cancelled, { once: true });
    });
    secret = await Promise.race([lookup(scope), cancel]);
  } catch {
    if (signal.aborted) return;
    throw failure('WECOM_CREDENTIAL_UNAVAILABLE');
  } finally { reading.removeEventListener('abort', cancelled); }
  if (signal.aborted) return;
  if (!valid(secret)) throw failure('WECOM_CREDENTIAL_UNAVAILABLE');
  await verify();
  if (signal.aborted) return;
  let socket: WecomSocket;
  try { socket = options.open ? options.open() : new WebSocket(endpoint); }
  catch { throw failure('WECOM_TRANSPORT_UNAVAILABLE'); }
  const messages = new AuthenticatedMessages();
  let finished = false, opening = false;
  let error: EnterpriseError | undefined, consuming: Promise<void> | undefined;
  let wake!: () => void;
  const done = new Promise<void>(resolve => { wake = resolve; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let outstanding: { id: string; auth: boolean } | undefined;
  let unbind: (() => void) | undefined;
  const receipts = new Map<string, (receipt?: unknown) => void>();
  const stop = (reason?: string) => {
    if (finished) return;
    finished = true;
    if (reason) error = failure(reason);
    clearTimeout(timer);
    secret = '';
    unbind?.();
    for (const settle of receipts.values()) settle();
    messages.close();
    wake();
  };
  const onAbort = () => stop();
  const onClose = () => stop(consuming ? undefined : 'WECOM_TRANSPORT_UNAVAILABLE');
  const onError = () => stop('WECOM_TRANSPORT_UNAVAILABLE');
  const send = async (auth: boolean) => {
    try {
      await verify();
      if (signal.aborted || finished) return;
      if (socket.readyState !== 1) { onClose(); return; }
      const cmd = auth ? 'aibot_subscribe' : 'ping';
      const id = cmd + '_' + randomUUID();
      outstanding = { id, auth };
      clearTimeout(timer);
      timer = setTimeout(() => stop(auth ? 'WECOM_AUTH_TIMEOUT' : 'WECOM_HEARTBEAT_TIMEOUT'), timeout);
      socket.send(JSON.stringify({ cmd, headers: { req_id: id }, ...(auth ? { body: { bot_id: scope.botId, secret } } : {}) }));
    } catch { stop('WECOM_SEND_BLOCKED'); }
    finally { secret = ''; }
  };
  const onOpen = () => {
    if (opening || finished) return;
    opening = true;
    void send(true);
  };
  const onFrame = (event: Event) => {
    if (finished || signal.aborted) return;
    if (!('data' in event) || typeof event.data !== 'string' || Buffer.byteLength(event.data) > 65536)
      return stop('WECOM_INPUT_LIMIT');
    let frame: unknown;
    try { frame = JSON.parse(event.data); } catch { return stop('WECOM_FRAME_INVALID'); }
    if (!object(frame) || !object(frame.headers) || !valid(frame.headers.req_id)) return stop('WECOM_FRAME_INVALID');
    if (frame.cmd === 'aibot_msg_callback') {
      if (consuming && object(frame.body) && frame.body.msgtype === 'text') messages.receive(event.data);
      return;
    }
    if (frame.cmd === 'aibot_event_callback') {
      if (object(frame.body) && object(frame.body.event) && frame.body.event.eventtype === 'disconnected_event')
        stop('WECOM_SESSION_REPLACED');
      return;
    }
    if (frame.cmd === undefined && receipts.has(frame.headers.req_id)) {
      receipts.get(frame.headers.req_id)!(frame);
      return;
    }
    if (frame.cmd !== undefined || !outstanding || frame.headers.req_id !== outstanding.id) return;
    const auth = outstanding.auth;
    outstanding = undefined;
    clearTimeout(timer);
    if (frame.errcode !== 0) return stop(auth ? 'WECOM_AUTH_REJECTED' : 'WECOM_HEARTBEAT_REJECTED');
    if (auth) {
      consuming = ingress.consumeAuthenticatedSocket(tenantId, workspaceId, connectionId, lease, messages, signal)
        .then(() => stop(), () => stop('WECOM_INGRESS_CLOSED'));
      const notices = options.notices;
      if (notices) {
        // Expose only the committed-job entry point. Neither the destination nor the text is caller-supplied.
        unbind = notices.bind(async (id, job) => {
          if (finished || signal.aborted || socket.readyState !== 1) throw failure('WECOM_CHANNEL_CLOSED');
          return notices.service.dispatch(tenantId, id, job, lease, async packet => {
            const key = packet.headers.req_id;
            if (finished || signal.aborted || socket.readyState !== 1 || receipts.has(key)) throw failure('WECOM_CHANNEL_CLOSED');
            return new Promise(resolve => {
              const timer = setTimeout(() => settle(), timeout);
              const settle = (receipt?: unknown) => {
                clearTimeout(timer); receipts.delete(key); resolve(receipt);
              };
              receipts.set(key, settle);
              try { socket.send(JSON.stringify(packet)); } catch { settle(); }
            });
          });
        });
      }
    }
    timer = setTimeout(() => { void send(false); }, interval);
  };

  try {
    timer = setTimeout(() => stop('WECOM_AUTH_TIMEOUT'), timeout);
    socket.addEventListener('open', onOpen);
    socket.addEventListener('message', onFrame);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) stop();
    else if (socket.readyState === 1) onOpen();
    else if (socket.readyState !== 0) onClose();
    await done;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    socket.removeEventListener('open', onOpen);
    socket.removeEventListener('message', onFrame);
    socket.removeEventListener('error', onError);
    socket.removeEventListener('close', onClose);
    messages.close();
    try { socket.close(); } catch { /* No data is sent on a closed channel. */ }
    await consuming;
  }
  if (error && !signal.aborted) throw error;
}
