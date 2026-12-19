// SPDX-License-Identifier: Apache-2.0
import { parseEnterpriseContract, type ExternalObjectRef } from '@mn/contracts';
import { EnterpriseError } from '@mn/enterprise-services';
import type { OperatingSource, OperatingSourceEvent } from './enterprise-operating.js';
import { salesReadableObjectTypes } from './enterprise-sales-read-client.js';

export interface SalesSourceEvent extends OperatingSourceEvent {
  readonly sourceOccurredAt: string;
  readonly objectRefs: readonly ExternalObjectRef[];
  readonly causedByOperationKey?: string;
  readonly causedByGoalId?: string;
}
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
  && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value);

/** Stable facts only. Authentication and source registration remain the trusted ingress caller's responsibility. */
export function normalizeSalesSourceEvents(source: OperatingSource, raw: unknown): readonly SalesSourceEvent[] {
  if (source.kind !== 'sales' || !text(source.id) || !text(source.tenantId) || !text(source.workspaceId)) throw new EnterpriseError('SOURCE_BINDING_CONFLICT', 409);
  const page = parseEnterpriseContract('EnterpriseProviderChanges', raw);
  if (page.changes.length > 100) throw new EnterpriseError('SOURCE_BATCH_INVALID', 400);
  return page.changes.map(change => {
    const reference = change.snapshot.objectRef;
    if (!('provider' in reference) || reference.provider !== 'sales') throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
    if (reference.tenantId !== source.tenantId || reference.workspaceId !== source.workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH', 403);
    if (!salesReadableObjectTypes.has(reference.objectType) || ![reference.objectType + '.insert', reference.objectType + '.update'].includes(change.sourceEventType)) {
      throw new EnterpriseError('SOURCE_EVENT_INVALID', 400);
    }
    return { id: change.sourceEventId, type: change.sourceEventType, sourceOccurredAt: change.sourceOccurredAt,
      objectRefs: [structuredClone(reference)], origin: change.origin ?? 'external',
      ...(change.causedByOperationKey !== undefined ? { causedByOperationKey: change.causedByOperationKey } : {}),
      ...(change.causedByGoalId !== undefined ? { causedByGoalId: change.causedByGoalId } : {}) };
  });
}
