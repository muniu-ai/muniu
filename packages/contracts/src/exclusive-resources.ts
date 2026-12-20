// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import type { EventAppendRequest, KernelEventV1 } from './events.js';
import { canonicalJson, verifyEventIntegrity } from './integrity.js';

export interface ExclusiveResourceClaimInput {
  readonly namespace: string;
  readonly resourceKey: string;
  readonly ownerAggregateType: string;
  readonly ownerAggregateId: string;
  readonly actorId: string;
  readonly occurredAt: string;
}
export interface ExclusiveResourceClaimReceipt { readonly claimed: true; }
export interface ExclusiveResourceOwnership {
  readonly namespace: string; readonly resourceKey: string; readonly tenantId: string;
  readonly ownerAggregateType: string; readonly ownerAggregateId: string; readonly claimEventId: string;
}
export interface ExclusiveResourceHistoryHead { readonly tenantId: string; readonly position: number; readonly digest?: string; }
export const EXCLUSIVE_RESOURCE_EVENT = 'resource.ownership_claimed';
export const EXCLUSIVE_RESOURCE_AGGREGATE = 'resource.ownership';
export class ExclusiveResourceError extends Error {
  constructor(readonly code: 'EXCLUSIVE_RESOURCE_INVALID' | 'EXCLUSIVE_RESOURCE_CONFLICT' | 'EXCLUSIVE_RESOURCE_HISTORY_INVALID' | 'EXCLUSIVE_RESOURCE_INDEX_INVALID') {
    super(code); this.name = 'ExclusiveResourceError';
  }
}
const named = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,99}$/u.test(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._@-]{0,199}$/u.test(value);
export function validateExclusiveResourceClaim(value: ExclusiveResourceClaimInput): ExclusiveResourceClaimInput {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'actorId,namespace,occurredAt,ownerAggregateId,ownerAggregateType,resourceKey') throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_INVALID');
  const copy = { namespace: value.namespace, resourceKey: value.resourceKey, ownerAggregateType: value.ownerAggregateType, ownerAggregateId: value.ownerAggregateId, actorId: value.actorId, occurredAt: value.occurredAt };
  if (!named(copy.namespace) || !named(copy.ownerAggregateType) || typeof copy.resourceKey !== 'string' || !/^[a-f0-9]{64}$/u.test(copy.resourceKey)
    || !identifier(copy.ownerAggregateId) || !identifier(copy.actorId) || typeof copy.occurredAt !== 'string' || !Number.isFinite(Date.parse(copy.occurredAt)) || new Date(copy.occurredAt).toISOString() !== copy.occurredAt) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_INVALID');
  return Object.freeze(copy);
}
export const exclusiveResourceKey = (namespace: string, resourceKey: string): string => namespace + '\0' + resourceKey;
export function exclusiveResourceEvent(tenantId: string, value: ExclusiveResourceClaimInput): EventAppendRequest {
  const input = validateExclusiveResourceClaim(value);
  const id = createHash('sha256').update(canonicalJson([input.namespace, input.resourceKey])).digest('hex');
  return { tenantId, aggregateType: EXCLUSIVE_RESOURCE_AGGREGATE, aggregateId: id, expectedStreamVersion: 0, type: EXCLUSIVE_RESOURCE_EVENT,
    actorId: input.actorId, generation: 0, correlationId: id,
    publicPayload: { namespace: input.namespace, resourceKey: input.resourceKey, ownerAggregateType: input.ownerAggregateType, ownerAggregateId: input.ownerAggregateId } };
}

/** Complete authenticated histories define ownership; the global index is only a derived constraint. */
export function replayExclusiveResourceClaims(events: Iterable<KernelEventV1>, hmacKey: Uint8Array, expectedHeads?: readonly ExclusiveResourceHistoryHead[]): ReadonlyMap<string, ExclusiveResourceOwnership> {
  try {
    const heads = new Map<string, { position: number; digest: string }>(), ids = new Set<string>(), claims = new Map<string, ExclusiveResourceOwnership>();
    for (const event of events) {
      const previous = heads.get(event.tenantId);
      if (event.schemaVersion !== 1 || !event.tenantId || !event.id || ids.has(event.id) || event.position !== (previous?.position ?? 0) + 1
        || event.previousDigest !== previous?.digest || !verifyEventIntegrity(event, hmacKey)) throw new Error();
      ids.add(event.id); heads.set(event.tenantId, { position: event.position, digest: event.digest });
      if (event.type !== EXCLUSIVE_RESOURCE_EVENT && event.aggregateType !== EXCLUSIVE_RESOURCE_AGGREGATE) continue;
      const payload = event.publicPayload;
      if (Object.keys(payload).sort().join(',') !== 'namespace,ownerAggregateId,ownerAggregateType,resourceKey') throw new Error();
      const input = validateExclusiveResourceClaim({ namespace: payload.namespace as string, resourceKey: payload.resourceKey as string,
        ownerAggregateType: payload.ownerAggregateType as string, ownerAggregateId: payload.ownerAggregateId as string, actorId: event.actorId, occurredAt: event.occurredAt });
      const expected = exclusiveResourceEvent(event.tenantId, input), key = exclusiveResourceKey(input.namespace, input.resourceKey);
      if (event.type !== expected.type || event.aggregateType !== expected.aggregateType || event.aggregateId !== expected.aggregateId || event.streamVersion !== 1 || claims.has(key)) throw new Error();
      claims.set(key, Object.freeze({ namespace: input.namespace, resourceKey: input.resourceKey, tenantId: event.tenantId,
        ownerAggregateType: input.ownerAggregateType, ownerAggregateId: input.ownerAggregateId, claimEventId: event.id }));
    }
    if (expectedHeads) {
      const seen = new Set<string>();
      for (const expected of expectedHeads) {
        if (seen.has(expected.tenantId) || !Number.isSafeInteger(expected.position) || expected.position < 0) throw new Error();
        seen.add(expected.tenantId); const actual = heads.get(expected.tenantId);
        if ((actual?.position ?? 0) !== expected.position || actual?.digest !== expected.digest) throw new Error();
      }
      if ([...heads.keys()].some(tenantId => !seen.has(tenantId))) throw new Error();
    }
    return claims;
  } catch { throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_HISTORY_INVALID'); }
}

export function assertExclusiveResourceIndex(actual: readonly ExclusiveResourceOwnership[], expected: ReadonlyMap<string, ExclusiveResourceOwnership>): void {
  const keys = new Set<string>();
  for (const item of actual) {
    const key = exclusiveResourceKey(item.namespace, item.resourceKey), owner = expected.get(key);
    if (keys.has(key) || !owner || canonicalJson(item) !== canonicalJson(owner)) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_INDEX_INVALID');
    keys.add(key);
  }
  if (keys.size !== expected.size) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_INDEX_INVALID');
}
