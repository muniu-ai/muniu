// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { StoragePort, StoredJob } from '@mn/storage';
import { EnterpriseError } from '@mn/enterprise-services';
import { WECOM_CONNECTION_JOB_KIND } from './enterprise-wecom-registry.js';
import { connectWecom, type ConnectionOptions } from './enterprise-wecom-transport.js';

type Options = Pick<ConnectionOptions, 'registry' | 'ingress' | 'lookup' | 'open'> & {
  readonly jobs: Pick<StoragePort, 'claimJob' | 'renewJobLease' | 'failJob'>;
  readonly now: () => string;
  readonly renewMs?: number;
  readonly reconnectMs?: number;
};

/** The connection owns an existing durable Job, never an evaluation or execution slot. */
export class EnterpriseWecomConnector {
  private readonly worker = 'wecom-' + randomUUID();
  private readonly shutdown = new AbortController();
  private readonly active = new Map<string, Promise<void>>();
  private claiming?: Promise<'started' | 'idle'>;
  private readonly renew: number;
  constructor(private readonly options: Options) {
    this.renew = options.renewMs ?? 8000;
    if (!Number.isSafeInteger(this.renew) || this.renew <= 0 || this.renew >= 15000)
      throw new EnterpriseError('WECOM_RENEWAL_INVALID', 400);
  }
  get activeCount() { return this.active.size; }
  async pollOnce(): Promise<'started' | 'idle'> {
    if (this.shutdown.signal.aborted || this.claiming || this.active.size >= 16) return 'idle';
    this.claiming = this.claim();
    try { return await this.claiming; } finally { this.claiming = undefined; }
  }
  private async claim(): Promise<'started' | 'idle'> {
    const { jobs, now } = this.options;
    const job = await jobs.claimJob(this.worker, now(), { kinds: [WECOM_CONNECTION_JOB_KIND] });
    if (!job || this.shutdown.signal.aborted) return 'idle';
    if (job.kind !== WECOM_CONNECTION_JOB_KIND || !job.workspaceId || job.leaseOwner !== this.worker
        || job.status !== 'leased' || this.active.has(job.id)) throw new EnterpriseError('WECOM_JOB_INVALID', 409);
    const held = this.hold(job, job.workspaceId).catch(() => {
      // Never log exceptions from a socket or credential provider. An unconfirmed lease expires in storage.
    }).finally(() => { this.active.delete(job.id); });
    this.active.set(job.id, held);
    return 'started';
  }
  private async hold(job: StoredJob, workspaceId: string) {
    const { connectionId, configurationVersion, credentialVersion } = job.payload;
    if (typeof connectionId !== 'string' || typeof configurationVersion !== 'number' || typeof credentialVersion !== 'number')
      throw new EnterpriseError('WECOM_JOB_INVALID', 409);
    const { jobs, registry, ingress, lookup, open, now, reconnectMs = 1000 } = this.options;
    const lease = { jobId: job.id, workerId: this.worker, fencingToken: job.fencingToken, configurationVersion, credentialVersion };
    const stopped = new AbortController();
    const signal = AbortSignal.any([this.shutdown.signal, stopped.signal]);
    const verify = () => registry.assertLease(job.tenantId, workspaceId, connectionId, lease);
    const renewal = (async () => {
      while (!signal.aborted) {
        await delay(this.renew, undefined, { signal });
        await verify();
        if (!signal.aborted) await jobs.renewJobLease(job.id, this.worker, job.fencingToken, now());
      }
    })().catch(() => stopped.abort());
    let backoff = reconnectMs;
    try {
      while (!signal.aborted) {
        await verify();
        const started = Date.now();
        try {
          await connectWecom({ registry, ingress, lookup, open, tenantId: job.tenantId, workspaceId, connectionId, lease, signal });
        } catch (error) {
          if (signal.aborted) break;
          if (error instanceof EnterpriseError && ['WECOM_AUTH_REJECTED', 'WECOM_SESSION_REPLACED'].includes(error.code)) {
            await verify();
            await jobs.failJob(job.id, this.worker, job.fencingToken, { code: error.code, retryable: false }, now());
            break;
          }
        }
        if (signal.aborted) break;
        await verify();
        if (Date.now() - started > 60000) backoff = reconnectMs;
        await delay(backoff, undefined, { signal });
        backoff = Math.min(60000, backoff * 2);
      }
    } finally { stopped.abort(); await renewal; }
  }
  async close(): Promise<void> {
    this.shutdown.abort();
    await this.claiming?.catch(() => {});
    for (const session of this.active.values()) await session;
  }
}
