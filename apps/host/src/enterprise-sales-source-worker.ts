// SPDX-License-Identifier: Apache-2.0
import { EnterpriseError } from '@mn/enterprise-services';
import { beginExternalReadInTransaction, type ExternalReadCommitment } from '@mn/kernel';
import type { WorkerJobHandler } from '@mn/worker';
import type { EnterpriseOperatingService } from './enterprise-operating.js';
import type { EnterpriseSalesReadClient } from './enterprise-sales-read-client.js';

export const SALES_SOURCE_READ_JOB = 'enterprise.sales-source.read';

export function createSalesSourceReadWorkerHandler(options: {
  readonly operating: EnterpriseOperatingService;
  readonly clientFor: (tenantId: string, workspaceId: string) => EnterpriseSalesReadClient | undefined;
}): WorkerJobHandler {
  const { operating } = options;
  const { store } = operating.bridge;
  return async (job, context) => {
    const { readId } = job.payload;
    if (job.kind !== SALES_SOURCE_READ_JOB || typeof readId !== 'string' || job.id !== 'external-read:' + readId) {
      throw new EnterpriseError('SALES_SOURCE_READ_INVALID', 409);
    }
    const commitment = await store.transact(job.tenantId, tx => tx.getProjection<ExternalReadCommitment>('kernel.externalRead', readId));
    if (!commitment || commitment.id !== readId || commitment.jobId !== job.id || commitment.tenantId !== job.tenantId
      || commitment.workspaceId !== job.workspaceId || commitment.jobKind !== SALES_SOURCE_READ_JOB) {
      throw new EnterpriseError('SALES_SOURCE_READ_INVALID', 409);
    }
    const boundary = { id: readId, tenantId: job.tenantId, jobId: job.id, workerId: context.workerId,
      fencingToken: context.fencingToken, authorityDigest: commitment.authorityDigest };

    try {
      context.signal.throwIfAborted();
      const client = options.clientFor(job.tenantId, commitment.workspaceId);
      if (!client) throw new EnterpriseError('FEDERATION_CONNECTION_UNAVAILABLE', 503);
      client.assertScope(job.tenantId, commitment.workspaceId);
      const { cursor } = await store.transact(job.tenantId, tx => {
        beginExternalReadInTransaction(tx, { ...boundary, occurredAt: operating.now() });
        const records = operating.bridge.snapshot(tx).records;
        const check = () => {
          context.signal.throwIfAborted();
          return operating.resolveLeasedSalesReadInTransaction(tx, records, boundary);
        };
        const resolved = check();
        tx.beforeCommit!(() => { check(); });
        return resolved;
      });
      const page = await client.listLeasedChanges(boundary, cursor, context.signal);
      const receipt = await operating.completeLeasedSalesRead(boundary, page, context.signal);
      context.acknowledgeJobSettlement?.(receipt);
      return receipt.value;
    } catch (error) {
      const receipt = await operating.failLeasedSalesRead(boundary, error instanceof EnterpriseError && error.code === 'FEDERATION_CONNECTION_UNAVAILABLE');
      context.acknowledgeJobSettlement?.(receipt);
      return receipt.value;
    }
  };
}
