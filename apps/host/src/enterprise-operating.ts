// SPDX-License-Identifier: Apache-2.0
import { businessObjectKey, reduceBusinessEvents } from '@mn/plugin-business';
import { enterpriseBusinessFacts } from './enterprise-business.js';
import { randomBytes } from 'node:crypto';
import { enterpriseObjectIdentity, parseEnterpriseContract, type BusinessObjectRef, type EnterpriseProviderObjectReference, type EnterpriseContractTypes, type Job, type JsonObject, type ResourceRef } from '@mn/contracts';
import { admitExternalReadInTransaction, assertExternalReadAuthorization, finishExternalReadInTransaction, appendKernelEvent, KernelError, sha256, type ExternalReadBoundary, type ExternalReadCommitment, type KernelJobSettlementReceipt, type KernelStore, type KernelTransaction } from '@mn/kernel';
import { EnterpriseError, reduceIdentityEvents, reduceAccessEvents, requireActor, type EnterpriseActor, type EnterpriseRecord } from '@mn/enterprise-services';
import type { EnterpriseEventRepository } from './enterprise-event-repository.js';
import { EnterpriseKernelBridge } from './enterprise-kernel-bridge.js';
import { executionBusinessObject, executionObjectAccess, executionConfiguration, executionPermissionDigest, executionRelationDigest } from './enterprise-execution-config.js';
import { normalizeSalesSourceEvents } from './enterprise-sales-source-events.js';
export const OPERATING = { policy: 'operating.policy', source: 'operating.source', trigger: 'operating.trigger', batch: 'operating.batch', command: 'operating.command', cursor: 'operating.cursor', subscription: 'operating.subscription' } as const;
type PolicyView = EnterpriseContractTypes['EnterpriseOperatingPolicyView'];
export type OperatingSources = PolicyView['sources'];
interface SalesObservation {
  readonly reference: EnterpriseContractTypes['ExternalObjectRef']; readonly fields: readonly string[];
  readonly owner: { readonly tenantId: string; readonly principalId: string; readonly sessionEpoch: number; readonly issuer: string; readonly subject: string };
  readonly sourceIds: readonly string[]; readonly bindingId: string; readonly bindingVersion: number; readonly bindingDigest: string;
  readonly observedAt: string; readonly digest: string;
}
type SalesObservationReader = (actor: EnterpriseActor, reference: EnterpriseContractTypes['ExternalObjectRef']) => Promise<EnterpriseContractTypes['EnterpriseProviderContentView']>;
export interface OperatingPolicy extends PolicyView { readonly acceptedEpoch?: number; readonly permissionDigest?: string; readonly acceptedSalesAuthority?: string; readonly salt: string; readonly relations: readonly string[]; readonly externalObservations?: readonly SalesObservation[]; }
interface Versioned { readonly id: string; readonly tenantId: string; readonly workspaceId: string; readonly streamVersion: number; }
export interface OperatingSource { readonly id: string; readonly tenantId: string; readonly workspaceId: string; readonly kind: 'web' | 'internal' | 'sales' | 'wecom' | 'timer'; }
export interface OperatingSubscription extends Versioned { readonly goalId?: string; readonly goalScopeId?: string; readonly batchId: string; readonly owner: EnterpriseActor; readonly permissionDigest: string; readonly sources: OperatingSources; readonly sourceIds: readonly string[]; readonly triggerIds: readonly string[]; readonly validUntil: string; readonly status: 'active' | 'paused'; }
interface SourceState extends OperatingSource { readonly streamVersion: number; }
export interface OperatingSourceEvent { readonly id: string; readonly type: string; readonly objectRefs: readonly EnterpriseProviderObjectReference[]; readonly origin: 'external' | 'muniu'; readonly sourceOccurredAt?: string; readonly causedByOperationKey?: string; readonly causedByGoalId?: string; readonly senderPrincipalId?: string; readonly message?: string; }
export interface OperatingTrigger extends Versioned { readonly sourceId: string; readonly sourceEventId: string; readonly eventType: string; readonly digest: string; readonly objectRefs: readonly EnterpriseProviderObjectReference[]; readonly status: 'received' | 'quarantined' | 'loop_filtered' | 'unauthorized'; readonly receivedAt: string; readonly origin?: 'external' | 'muniu'; readonly sourceOccurredAt?: string; readonly causedByOperationKey?: string; readonly causedByGoalId?: string; readonly senderPrincipalId?: string; readonly message?: string; }
interface LeasedSalesTrigger extends OperatingTrigger { readonly policyId: string; readonly policyVersion: number; readonly ownerPrincipalId: string; }
export interface OperatingBatch extends Versioned { readonly policyId?: string; readonly policyVersion?: number; readonly owner: EnterpriseActor; readonly permissionDigest: string; readonly topic: string; readonly triggerIds: readonly string[]; readonly sources: OperatingSources; readonly mode: 'observe' | 'execute'; readonly evaluation: PolicyView['evaluation']; readonly validUntil: string; readonly status: 'pending' | 'evaluating' | 'evaluated' | 'blocked' | 'cancelled' | 'needs_reconciliation'; readonly priority: 'manual' | 'ordinary'; readonly createdAt: string; readonly reasonCode?: string; readonly attemptId?: string; readonly cancelRequested?: boolean; }
export interface OperatingCursor extends Versioned { readonly cursor: string | null; readonly nextPollAt: string; readonly failures: number; readonly pollLease?: number; }
interface LeasedSalesCursor extends Versioned {
  readonly sourceId: string; readonly policyId: string; readonly policyVersion: number; readonly ownerPrincipalId: string; readonly ownerSessionEpoch: number;
  readonly readId: string; readonly authorizationDigest: string; readonly pageDigest: string; readonly cursor: string; readonly nextPollAt?: string;
}
const SALES_POLL_INTERVAL_MS = 300_000;
const salesReadRetryNamespace = 'operating.sales_read_retry';
interface SalesReadRetry extends Versioned { readonly failedReadId: string; readonly dueAt: string; }
const salesReadRetryKey = (references: readonly ResourceRef[]) => sha256(references.filter(ref => ref.namespace !== salesReadRetryNamespace));
const salesReadPauseCodes = new Set(['POLICY_INACTIVE', 'POLICY_AUTHORITY_CHANGED', 'SESSION_REVOKED', 'MEMBER_NOT_ACTIVE', 'MEMBERSHIP_REQUIRED',
  'SOURCE_UNAVAILABLE', 'SOURCE_BINDING_CONFLICT', 'OBJECT_SCOPE_MISMATCH', 'PROVIDER_NOT_RESPONSIBLE', 'PROVIDER_CAPABILITY_UNAVAILABLE',
  'EXTERNAL_READ_DENIED', 'EXTERNAL_READ_REPLAY_BLOCKED', 'SOURCE_CURSOR_CONFLICT']);
const objectKey = (r: EnterpriseProviderObjectReference) => sha256(enterpriseObjectIdentity(r));
function localSource(reference: EnterpriseProviderObjectReference): BusinessObjectRef {
  if ('provider' in reference) throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
  return parseEnterpriseContract('BusinessObjectRef', reference);
}
const policyKey = (workspaceId: string, id: string) => sha256([workspaceId, id]);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value);
const view = (p: OperatingPolicy): PolicyView => { const { salt: _salt, relations: _relations, acceptedEpoch: _epoch, permissionDigest: _digest, acceptedSalesAuthority: _authority, externalObservations: _observations, ...result } = p; return result; };
export interface EnterpriseSourceAdapter {
  readonly objectTypes: readonly BusinessObjectRef['objectType'][];
  current(tx: KernelTransaction, reference: BusinessObjectRef): BusinessObjectRef;
  assertRead(tx: KernelTransaction, actor: EnterpriseActor, reference: BusinessObjectRef, fields: readonly string[]): void;
  read(actor: EnterpriseActor, reference: BusinessObjectRef, fields: readonly string[], query: string, maxBytes: number): Promise<JsonObject>;
}
export class EnterpriseOperatingService {
  private readonly sourceAdapters = new Map<string, EnterpriseSourceAdapter>();
  private salesObservationReader?: SalesObservationReader;
  readonly bridge: EnterpriseKernelBridge;
  readonly now: () => string;
  constructor(readonly options: { store: KernelStore; repository: EnterpriseEventRepository; now?: () => string }) { this.bridge = new EnterpriseKernelBridge(options); this.now = options.now ?? (() => new Date().toISOString()); }
  /** Host-only composition hook. It does not register an executable or background source adapter. */
  configureSalesObservationReader(reader: SalesObservationReader): void { this.salesObservationReader = reader; }
  private salesDefinition(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string, policy: Pick<PolicyView, 'sourceIds' | 'sources' | 'mode' | 'work'>,
    records: readonly EnterpriseRecord[] = this.bridge.snapshot(tx).records) {
    this.actorRecords(records, actor, workspaceId);
    const identity = reduceIdentityEvents(records), binding = executionConfiguration(records, workspaceId).binding;
    if (identity.workspaces.get(workspaceId)?.mode !== 'sales' || !binding || binding.mode !== 'sales') throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
    if (policy.mode !== 'observe' || policy.work !== undefined) throw new EnterpriseError('SALES_OBSERVE_ONLY', 409);
    const sources = policy.sourceIds.map(id => {
      const source = tx.getProjection<SourceState>(OPERATING.source, id);
      if (!source || source.tenantId !== actor.tenantId || source.workspaceId !== workspaceId || source.kind !== 'sales') throw new EnterpriseError('SOURCE_UNAVAILABLE', 409);
      return source;
    });
    for (const source of policy.sources) {
      const ref = source.reference;
      if (!('provider' in ref) || ref.provider !== 'sales' || ref.tenantId !== actor.tenantId || ref.workspaceId !== workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
      if (!['customer', 'opportunity', 'order'].includes(ref.objectType) || !binding.bindings.some(entry => entry.objectType === ref.objectType && entry.provider === 'sales' && entry.supportedPorts.includes('readSnapshot'))) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    }
    return { binding, sources };
  }
  private salesObservationAuthority(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string, policy: OperatingPolicy,
    records: readonly EnterpriseRecord[] = this.bridge.snapshot(tx).records): string {
    const member = this.actorRecords(records, actor, workspaceId), definition = this.salesDefinition(tx, actor, workspaceId, policy, records);
    const access = reduceAccessEvents(records), active = [...access.roles.values(), ...access.grants.values()].filter(grant => grant.workspaceId === workspaceId
      && grant.principalId === actor.principalId && !grant.revokedAt && Date.parse(grant.expiresAt) > Date.parse(this.now())).map(grant => grant.id).sort();
    return sha256({ definition, identity: [member.issuer, member.subject, member.sessionEpoch], permissions: executionPermissionDigest(records, actor.principalId, workspaceId), active,
      departments: [...access.departments.values()].filter(value => value.workspaceId === workspaceId).sort((left, right) => left.id.localeCompare(right.id)) });
  }
  private async prepareSalesObservations(actor: EnterpriseActor, workspaceId: string, id: string, expected: number, key: string) {
    const initial = await this.bridge.store.transact(actor.tenantId, tx => {
      const policy = tx.getProjection<OperatingPolicy>(OPERATING.policy, policyKey(workspaceId, id));
      if (!policy || !policy.sources.some(source => 'provider' in source.reference)) return undefined;
      const member = this.actor(tx, actor, workspaceId);
      if (policy.responsiblePrincipalId !== actor.principalId) throw new EnterpriseError('POLICY_RESPONSIBLE_REQUIRED');
      if (!actor.sessionId) throw new EnterpriseError('FEDERATION_SESSION_REQUIRED', 401);
      const previous = tx.getProjection<{ digest: string }>(OPERATING.command, sha256([actor.principalId, workspaceId, key]));
      if (previous && previous.digest !== sha256(['control', id, 'accept', expected])) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
      if (!previous && policy.streamVersion !== expected) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
      if (!previous && policy.status === 'closed') throw new EnterpriseError('POLICY_CLOSED', 409);
      const check = () => {
        if (Date.parse(policy.validUntil) <= Date.parse(this.now())) throw new EnterpriseError('POLICY_EXPIRED', 409);
        const definition = this.salesDefinition(tx, actor, workspaceId, policy);
        if (policy.sources.some((source, index) => sha256([policy.salt, source, definition]) !== policy.relations[index])) throw new EnterpriseError('POLICY_AUTHORITY_CHANGED', 409);
      };
      this.guard(tx, check);
      const { binding } = this.salesDefinition(tx, actor, workspaceId, policy);
      return { policy, policyDigest: sha256(policy), authority: this.salesObservationAuthority(tx, actor, workspaceId, policy), binding,
        owner: { tenantId: actor.tenantId, principalId: actor.principalId, sessionEpoch: actor.sessionEpoch, issuer: member.issuer, subject: member.subject } };
    });
    if (!initial) return undefined;
    const read = this.salesObservationReader;
    if (!read) throw new EnterpriseError('SALES_OBSERVATION_READER_REQUIRED', 503);
    const observations: SalesObservation[] = [];
    for (const source of initial.policy.sources) {
      const reference = parseEnterpriseContract('ExternalObjectRef', source.reference), content = parseEnterpriseContract('EnterpriseProviderContentView', await read(actor, reference));
      if (sha256(content.reference) !== sha256(reference)) throw new EnterpriseError('SOURCE_VERSION_CONFLICT', 409);
      if (source.fields.some(field => !Object.hasOwn(content.values, field) || content.values[field] === undefined)) throw new EnterpriseError('FIELD_ACCESS_DENIED');
      const selected = Object.fromEntries(source.fields.map(field => [field, content.values[field]]));
      observations.push({ reference, fields: [...source.fields], owner: initial.owner, sourceIds: [...initial.policy.sourceIds],
        bindingId: initial.binding.id, bindingVersion: initial.binding.streamVersion, bindingDigest: sha256(initial.binding), observedAt: this.now(), digest: sha256([initial.policy.salt, reference, source.fields, selected]) });
    }
    return { ...initial, observations };
  }
  private salesReadAdmissionScope(tx: KernelTransaction, tenantId: string, workspaceId: string, id: string, expected: number, sourceId: string,
    records: readonly EnterpriseRecord[] = this.bridge.snapshot(tx).records) {
    const policy = tx.getProjection<OperatingPolicy>(OPERATING.policy, policyKey(workspaceId, id));
    if (!policy || policy.tenantId !== tenantId || policy.workspaceId !== workspaceId) throw new EnterpriseError('POLICY_NOT_FOUND', 404);
    if (policy.streamVersion !== expected) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
    if (policy.status !== 'active' || policy.mode !== 'observe' || policy.work !== undefined || policy.reasonCode !== 'SALES_DURABLE_AUTHORITY_REQUIRED'
      || !Number.isSafeInteger(policy.acceptedEpoch) || policy.acceptedEpoch! < 1 || !/^[a-f0-9]{64}$/.test(policy.permissionDigest ?? '')
      || !/^[a-f0-9]{64}$/.test(policy.acceptedSalesAuthority ?? '')
      || !Array.isArray(policy.externalObservations) || !policy.externalObservations.length || policy.externalObservations.length !== policy.sources.length)
      throw new EnterpriseError('SALES_SOURCE_AUTHORITY_REQUIRED', 409);
    const now = Date.parse(this.now());
    if (!Number.isFinite(Date.parse(policy.validUntil)) || Date.parse(policy.validUntil) <= now) throw new EnterpriseError('POLICY_INACTIVE', 409);
    if (!policy.sourceIds.includes(sourceId)) throw new EnterpriseError('SOURCE_BINDING_CONFLICT', 409);
    const actor: EnterpriseActor = { tenantId, principalId: policy.responsiblePrincipalId, sessionEpoch: policy.acceptedEpoch! };
    const member = this.actorRecords(records, actor, workspaceId), definition = this.salesDefinition(tx, actor, workspaceId, policy, records);
    const source = definition.sources.find(value => value.id === sourceId);
    if (!source) throw new EnterpriseError('SOURCE_BINDING_CONFLICT', 409);
    if (executionPermissionDigest(records, actor.principalId, workspaceId) !== policy.permissionDigest
      || this.salesObservationAuthority(tx, actor, workspaceId, policy, records) !== policy.acceptedSalesAuthority
      || !/^[a-f0-9]{64}$/.test(policy.salt) || policy.relations.length !== policy.sources.length
      || policy.sources.some((value, index) => sha256([policy.salt, value, definition]) !== policy.relations[index])) throw new EnterpriseError('POLICY_AUTHORITY_CHANGED', 409);
    const owner = { tenantId, principalId: actor.principalId, sessionEpoch: actor.sessionEpoch, issuer: member.issuer, subject: member.subject };
    const bindingDigest = sha256(definition.binding);
    for (const [index, observation] of policy.externalObservations.entries()) {
      const selected = policy.sources[index]!;
      if (!observation || sha256(observation.reference) !== sha256(selected.reference) || sha256(observation.fields) !== sha256(selected.fields)
        || sha256(observation.owner) !== sha256(owner) || sha256(observation.sourceIds) !== sha256(policy.sourceIds)
        || observation.bindingId !== definition.binding.id || observation.bindingVersion !== definition.binding.streamVersion || observation.bindingDigest !== bindingDigest
        || !Number.isFinite(Date.parse(observation.observedAt)) || Date.parse(observation.observedAt) > now
        || !/^[a-f0-9]{64}$/.test(observation.digest)) throw new EnterpriseError('POLICY_AUTHORITY_CHANGED', 409);
    }
    const access = reduceAccessEvents(records), grants = [...access.roles.values(), ...access.grants.values()].filter(grant => grant.workspaceId === workspaceId
      && grant.principalId === actor.principalId && !grant.revokedAt);
    const expiry = Math.min(Date.parse(policy.validUntil), ...grants.filter(grant => Date.parse(grant.expiresAt) > now).map(grant => Date.parse(grant.expiresAt)));
    return { policy, source, owner, bindingDigest, expiresAt: new Date(expiry).toISOString() };
  }
  private salesReadPage(tx: KernelTransaction, policy: OperatingPolicy, source: SourceState, owner: SalesObservation['owner']) {
    const { tenantId, workspaceId, id: policyId, streamVersion: policyVersion } = policy;
    const { id: sourceId } = source;
    const keys = [tenantId, workspaceId, policyId, policyVersion];
    const partition = sha256([...keys, owner.principalId, owner.sessionEpoch, sourceId]);
    const cursorId = 'sales-policy-cursor:' + partition;
    const previous = tx.getProjection<LeasedSalesCursor>(OPERATING.cursor, cursorId);
    if (previous && (previous.id !== cursorId || previous.tenantId !== tenantId || previous.workspaceId !== workspaceId
      || previous.policyId !== policyId || previous.policyVersion !== policyVersion || previous.sourceId !== sourceId || previous.ownerPrincipalId !== owner.principalId
      || previous.ownerSessionEpoch !== owner.sessionEpoch || !Number.isSafeInteger(previous.streamVersion) || previous.streamVersion < 1
      || typeof previous.cursor !== 'string' || !previous.cursor || previous.cursor.length > 4096
      || (previous.nextPollAt !== undefined && !Number.isFinite(Date.parse(previous.nextPollAt))))) throw new EnterpriseError('SOURCE_CURSOR_CONFLICT', 409);
    const resources: (ResourceRef & { readonly streamVersion?: number })[] = [{ namespace: OPERATING.policy, resourceId: policyKey(workspaceId, policyId), digest: sha256(policy) },
      { namespace: OPERATING.source, resourceId: sourceId, digest: sha256(source) },
      ...(previous ? [{ namespace: OPERATING.cursor, resourceId: cursorId, streamVersion: previous.streamVersion, digest: sha256(previous) }] : [])];
    const retryId = salesReadRetryKey(resources), retry = tx.getProjection<SalesReadRetry>(salesReadRetryNamespace, retryId);
    if (retry && (retry.id !== retryId || retry.tenantId !== tenantId || retry.workspaceId !== workspaceId || !Number.isFinite(Date.parse(retry.dueAt))
      || !Number.isSafeInteger(retry.streamVersion) || retry.streamVersion < 1 || tx.getProjection<ExternalReadCommitment>('kernel.externalRead', retry.failedReadId)?.status !== 'failed')) {
      throw new EnterpriseError('SOURCE_CURSOR_CONFLICT', 409);
    }
    return { partition, cursorId, previous, retry, cursor: previous?.cursor ?? null,
      readId: 'sales-source-read:' + sha256([...keys, sourceId, ...(previous ? [previous.streamVersion] : []), ...(retry ? ['retry', retry.streamVersion] : [])]),
      resourceRefs: retry ? [...resources, { namespace: salesReadRetryNamespace, resourceId: retry.id, streamVersion: retry.streamVersion, digest: sha256(retry) }] : resources };
  }
  /** Persists one read per input cursor. The caller never supplies or advances the cursor. */
  async admitSalesSourceRead(tenantId: string, workspaceId: string, id: string, expectedPolicyVersion: number, sourceId: string, signal?: AbortSignal): Promise<ExternalReadCommitment> {
    if (![tenantId, workspaceId, id, sourceId].every(text) || !Number.isSafeInteger(expectedPolicyVersion) || expectedPolicyVersion < 1) throw new EnterpriseError('INVALID_BODY', 400);
    return this.bridge.store.transact(tenantId, tx => {
      const scope = this.salesReadAdmissionScope(tx, tenantId, workspaceId, id, expectedPolicyVersion, sourceId), scopeDigest = sha256(scope);
      const page = this.salesReadPage(tx, scope.policy, scope.source, scope.owner);
      this.guard(tx, () => {
        signal?.throwIfAborted();
        if (sha256(this.salesReadAdmissionScope(tx, tenantId, workspaceId, id, expectedPolicyVersion, sourceId)) !== scopeDigest) throw new EnterpriseError('POLICY_AUTHORITY_CHANGED', 409);
        if (sha256(this.salesReadPage(tx, scope.policy, scope.source, scope.owner).resourceRefs) !== sha256(page.resourceRefs)) throw new EnterpriseError('SOURCE_CURSOR_CONFLICT', 409);
      });
      if (page.previous) {
        const completed = tx.getProjection<ExternalReadCommitment>('kernel.externalRead', page.previous.readId);
        if (!completed || completed.status !== 'completed' || completed.tenantId !== tenantId || completed.workspaceId !== workspaceId
          || completed.principalId !== scope.owner.principalId || completed.authorityDigest !== scopeDigest
          || page.previous.authorizationDigest !== scopeDigest) throw new EnterpriseError('SOURCE_CURSOR_CONFLICT', 409);
        if (page.previous.nextPollAt && Date.parse(page.previous.nextPollAt) > Date.parse(this.now())) return completed;
      }
      if (page.retry && Date.parse(page.retry.dueAt) > Date.parse(this.now())) throw new EnterpriseError('SALES_SOURCE_READ_DEFERRED', 409);
      const previous = tx.getProjection<ExternalReadCommitment>('kernel.externalRead', page.readId);
      return admitExternalReadInTransaction(tx, { id: page.readId, tenantId, workspaceId, principalId: scope.owner.principalId,
        toolId: 'provider.sales.listChanges', toolVersion: '1', effectClass: 'external_read', jobKind: 'enterprise.sales-source.read',
        resourceRefs: page.resourceRefs,
        requestDigest: sha256({ operation: 'listChanges', workspaceId, sourceId, cursor: page.cursor }), authorityDigest: scopeDigest,
        replayScopeDigest: sha256({ tenantId, workspaceId, sourceId, owner: scope.owner, operation: 'listChanges',
          sources: scope.policy.sources.map(value => enterpriseObjectIdentity(value.reference)).sort((left, right) => sha256(left).localeCompare(sha256(right))) }),
        expiresAt: scope.expiresAt, now: previous?.now ?? this.now(),
      });
    });
  }
  /** Invoked by the Host cycle only for its configured Sales connection. */
  async scheduleSalesSourceReads(tenantId: string, workspaceId: string, sourceId: string, signal?: AbortSignal): Promise<void> {
    const policies = await this.bridge.store.transact(tenantId, tx => tx.listProjections<OperatingPolicy>(OPERATING.policy)
      .filter(policy => policy.tenantId === tenantId && policy.workspaceId === workspaceId && policy.status === 'active'
        && policy.reasonCode === 'SALES_DURABLE_AUTHORITY_REQUIRED' && policy.sourceIds.includes(sourceId)));
    for (const policy of policies) {
      if (signal?.aborted) return;
      let reasonCode: string;
      try {
        const read = await this.admitSalesSourceRead(tenantId, workspaceId, policy.id, policy.streamVersion, sourceId, signal);
        if (read.status !== 'failed' && read.status !== 'needs_reconciliation') continue;
        reasonCode = read.status === 'needs_reconciliation' ? 'SALES_SOURCE_READ_NEEDS_RECONCILIATION' : 'SALES_SOURCE_READ_FAILED';
      } catch (error) {
        if (signal?.aborted) return;
        if (!(error instanceof EnterpriseError || error instanceof KernelError)) throw error;
        if (['POLICY_NOT_FOUND', 'STREAM_VERSION_CONFLICT', 'SALES_SOURCE_AUTHORITY_REQUIRED', 'SALES_SOURCE_READ_DEFERRED'].includes(error.code)) continue;
        if (!salesReadPauseCodes.has(error.code)) throw error;
        reasonCode = error.code;
      }
      await this.bridge.store.transact(tenantId, tx => {
        const current = tx.getProjection<OperatingPolicy>(OPERATING.policy, policyKey(workspaceId, policy.id));
        if (signal?.aborted || current?.streamVersion !== policy.streamVersion || current.status !== 'active') return;
        this.record(tx, OPERATING.policy, { ...current, status: 'paused', reasonCode, streamVersion: current.streamVersion + 1 },
          'enterprise-system:router', 'operating.policy_suspended');
      });
    }
  }
  /** Synchronous, read-only resolver. The caller supplies its verified snapshot and repeats this check before commit. */
  resolveLeasedSalesReadInTransaction(tx: KernelTransaction, records: readonly EnterpriseRecord[], boundary: Omit<ExternalReadBoundary, 'occurredAt'>): {
    actor: EnterpriseActor; workspaceId: string; sourceId: string; expiresAt: string; authorizationDigest: string; requestDigest: string; cursor: string | null;
    readScope: readonly { readonly objectType: 'customer' | 'opportunity' | 'order'; readonly objectId: string; readonly fields: readonly string[] }[];
  } {
    function invalid(): never { throw new EnterpriseError('SALES_SOURCE_READ_INVALID', 409); }
    if (![boundary.id, boundary.tenantId, boundary.jobId, boundary.workerId].every(text) || !Number.isSafeInteger(boundary.fencingToken) || boundary.fencingToken < 1
      || typeof tx.assertJobLease !== 'function') invalid();
    const commitment = tx.getProjection<ExternalReadCommitment>('kernel.externalRead', boundary.id);
    if (!commitment || commitment.id !== boundary.id || commitment.tenantId !== boundary.tenantId || commitment.jobId !== boundary.jobId
      || commitment.jobId !== 'external-read:' + commitment.id || commitment.toolId !== 'provider.sales.listChanges' || commitment.toolVersion !== '1'
      || commitment.effectClass !== 'external_read' || commitment.jobKind !== 'enterprise.sales-source.read' || commitment.authorityDigest !== boundary.authorityDigest
      || commitment.status !== 'started' || !Number.isSafeInteger(commitment.streamVersion) || commitment.streamVersion < 2
      || commitment.startedFence !== boundary.fencingToken || !Array.isArray(commitment.resourceRefs) || commitment.resourceRefs.length < 2
      || commitment.resourceRefs.length > 4) invalid();
    const policyRef = commitment.resourceRefs.find(ref => ref.namespace === OPERATING.policy), sourceRef = commitment.resourceRefs.find(ref => ref.namespace === OPERATING.source);
    if (!policyRef || !sourceRef || !text(policyRef.resourceId) || !text(sourceRef.resourceId)) invalid();
    const policy = tx.getProjection<OperatingPolicy>(OPERATING.policy, policyRef.resourceId), source = tx.getProjection<SourceState>(OPERATING.source, sourceRef.resourceId);
    if (!policy || !source || policy.tenantId !== boundary.tenantId || source.tenantId !== boundary.tenantId || policy.workspaceId !== commitment.workspaceId
      || source.workspaceId !== commitment.workspaceId || policyRef.resourceId !== policyKey(policy.workspaceId, policy.id) || sourceRef.resourceId !== source.id) invalid();
    const job = tx.getProjection<Job>('job', boundary.jobId);
    if (!job || job.id !== boundary.jobId || job.tenantId !== boundary.tenantId || job.workspaceId !== commitment.workspaceId
      || job.kind !== commitment.jobKind || job.idempotencyKey !== job.id || job.createdAt !== commitment.now
      || sha256(job.payload) !== sha256({ readId: commitment.id })) invalid();
    const now = this.now(); tx.assertJobLease!({ jobId: boundary.jobId, workerId: boundary.workerId, fencingToken: boundary.fencingToken, occurredAt: now });
    const scope = this.salesReadAdmissionScope(tx, boundary.tenantId, commitment.workspaceId, policy.id, policy.streamVersion, source.id, records);
    const authorizationDigest = sha256(scope), page = this.salesReadPage(tx, scope.policy, scope.source, scope.owner);
    if (commitment.id !== page.readId || sha256(commitment.resourceRefs) !== sha256(page.resourceRefs)
      || commitment.principalId !== scope.owner.principalId || commitment.authorityDigest !== authorizationDigest || commitment.expiresAt !== scope.expiresAt
      || commitment.requestDigest !== sha256({ operation: 'listChanges', workspaceId: commitment.workspaceId, sourceId: source.id, cursor: page.cursor })
      || commitment.replayScopeDigest !== sha256({ tenantId: boundary.tenantId, workspaceId: commitment.workspaceId, sourceId: source.id, owner: scope.owner, operation: 'listChanges',
        sources: scope.policy.sources.map(value => enterpriseObjectIdentity(value.reference)).sort((left, right) => sha256(left).localeCompare(sha256(right))) })) invalid();
    assertExternalReadAuthorization(tx, commitment, authorizationDigest, now);
    const readScope = new Map<string, { objectType: 'customer' | 'opportunity' | 'order'; objectId: string; fields: string[] }>();
    for (const selected of scope.policy.sources) {
      const type = selected.reference.objectType;
      if (type !== 'customer' && type !== 'opportunity' && type !== 'order') invalid();
      const key = sha256([type, selected.reference.objectId]), previous = readScope.get(key);
      readScope.set(key, { objectType: type, objectId: selected.reference.objectId, fields: [...new Set([...(previous?.fields ?? []), ...selected.fields])].sort() });
    }
    return { actor: { tenantId: boundary.tenantId, principalId: scope.owner.principalId, sessionEpoch: scope.owner.sessionEpoch },
      workspaceId: commitment.workspaceId, sourceId: source.id, expiresAt: commitment.expiresAt, authorizationDigest, requestDigest: commitment.requestDigest, cursor: page.cursor,
      readScope: [...readScope.values()].sort((left, right) => (left.objectType + ':' + left.objectId).localeCompare(right.objectType + ':' + right.objectId)) };
  }
  async failLeasedSalesRead(boundary: Omit<ExternalReadBoundary, 'occurredAt'>, connectionUnavailable: boolean): Promise<KernelJobSettlementReceipt> {
    return this.bridge.store.transact(boundary.tenantId, tx => {
      const commitment = tx.getProjection<ExternalReadCommitment>('kernel.externalRead', boundary.id);
      if (!commitment || commitment.jobKind !== 'enterprise.sales-source.read' || commitment.authorityDigest !== boundary.authorityDigest) {
        throw new EnterpriseError('SALES_SOURCE_READ_INVALID', 409);
      }
      const unknown = commitment.status === 'started', occurredAt = this.now();
      // A started read may have reached Sales, even when the next Worker never sent a request.
      const receipt = finishExternalReadInTransaction(tx, { ...boundary, occurredAt, outcome: unknown ? 'needs_reconciliation' : 'failed',
        value: { readId: boundary.id, code: unknown ? 'UNKNOWN_EXTERNAL_SIDE_EFFECT' : 'SALES_SOURCE_READ_NOT_STARTED' } });
      if (!unknown && connectionUnavailable) {
        const retryId = salesReadRetryKey(commitment.resourceRefs), previous = tx.getProjection<SalesReadRetry>(salesReadRetryNamespace, retryId);
        const streamVersion = (previous?.streamVersion ?? 0) + 1;
        const delay = Math.min(3_600_000, SALES_POLL_INTERVAL_MS * 2 ** Math.min(4, streamVersion - 1));
        this.record(tx, salesReadRetryNamespace, { id: retryId, tenantId: boundary.tenantId, workspaceId: commitment.workspaceId, streamVersion,
          failedReadId: commitment.id, dueAt: new Date(Date.parse(occurredAt) + delay).toISOString() }, 'enterprise-system:router', 'operating.sales_read_deferred');
      }
      return receipt;
    });
  }
  /** Commits the exact leased page, cursor and task state together. */
  async completeLeasedSalesRead(boundary: Omit<ExternalReadBoundary, 'occurredAt'>, rawPage: unknown, signal?: AbortSignal): Promise<KernelJobSettlementReceipt> {
    return this.bridge.store.transact(boundary.tenantId, tx => {
      signal?.throwIfAborted();
      const records = this.bridge.snapshot(tx).records, resolved = this.resolveLeasedSalesReadInTransaction(tx, records, boundary);
      const commitment = tx.getProjection<ExternalReadCommitment>('kernel.externalRead', boundary.id)!;
      const policyRef = commitment.resourceRefs.find(ref => ref.namespace === OPERATING.policy)!;
      const policy = tx.getProjection<OperatingPolicy>(OPERATING.policy, policyRef.resourceId)!;
      const scope = this.salesReadAdmissionScope(tx, boundary.tenantId, resolved.workspaceId, policy.id, policy.streamVersion, resolved.sourceId, records);
      const page = parseEnterpriseContract('EnterpriseProviderChanges', rawPage), events = normalizeSalesSourceEvents(scope.source, page);
      if (events.some(event => event.objectRefs.some(ref => !resolved.readScope.some(allowed => allowed.objectType === ref.objectType && allowed.objectId === ref.objectId))))
        throw new EnterpriseError('OBJECT_ACCESS_DENIED', 403);
      const { partition, cursorId, previous } = this.salesReadPage(tx, policy, scope.source, scope.owner);
      if (events.length && page.nextCursor === resolved.cursor) throw new EnterpriseError('SOURCE_CURSOR_NOT_ADVANCED', 409);
      const pageDigest = sha256({ events, nextCursor: page.nextCursor });
      const currentAuthority = () => {
        signal?.throwIfAborted();
        const current = this.salesReadAdmissionScope(tx, boundary.tenantId, resolved.workspaceId, policy.id, policy.streamVersion, resolved.sourceId, records);
        if (sha256(current) !== resolved.authorizationDigest) throw new EnterpriseError('POLICY_AUTHORITY_CHANGED', 409);
        assertExternalReadAuthorization(tx, commitment, resolved.authorizationDigest, this.now());
      };
      currentAuthority();
      let accepted = 0, duplicate = 0;
      for (const input of events) {
        const id = sha256(['leased-sales-event', partition, input.id]), digest = sha256(input), prior = tx.getProjection<OperatingTrigger>(OPERATING.trigger, id);
        if (prior) {
          if (prior.digest !== digest) throw new EnterpriseError('SOURCE_EVENT_CONFLICT', 409);
          duplicate++; continue;
        }
        const trigger: LeasedSalesTrigger = {
          id, tenantId: boundary.tenantId, workspaceId: resolved.workspaceId, streamVersion: 1, sourceId: resolved.sourceId,
          policyId: policy.id, policyVersion: policy.streamVersion, ownerPrincipalId: resolved.actor.principalId,
          sourceEventId: input.id, eventType: input.type, digest, objectRefs: input.objectRefs,
          status: input.origin === 'muniu' ? 'loop_filtered' : 'received', receivedAt: this.now(), origin: input.origin, sourceOccurredAt: input.sourceOccurredAt,
          ...(input.causedByOperationKey !== undefined ? { causedByOperationKey: input.causedByOperationKey } : {}),
          ...(input.causedByGoalId !== undefined ? { causedByGoalId: input.causedByGoalId } : {}),
        };
        this.record(tx, OPERATING.trigger, trigger, 'enterprise-system:router', 'operating.source_received'); accepted++;
      }
      const occurredAt = this.now(), cursor: LeasedSalesCursor = { id: cursorId, tenantId: boundary.tenantId, workspaceId: resolved.workspaceId, streamVersion: (previous?.streamVersion ?? 0) + 1,
        sourceId: resolved.sourceId, policyId: policy.id, policyVersion: policy.streamVersion, ownerPrincipalId: resolved.actor.principalId,
        ownerSessionEpoch: resolved.actor.sessionEpoch, readId: commitment.id, authorizationDigest: resolved.authorizationDigest, pageDigest, cursor: page.nextCursor,
        nextPollAt: new Date(Date.parse(occurredAt) + SALES_POLL_INTERVAL_MS).toISOString() };
      this.record(tx, OPERATING.cursor, cursor, 'enterprise-system:router', 'operating.sales_policy_cursor_advanced');
      // finish validates the live physical lease before changing the commitment and Job to their terminal states.
      const receipt = finishExternalReadInTransaction(tx, { ...boundary, occurredAt, authorityDigest: resolved.authorizationDigest,
        outcome: 'completed', value: { readId: commitment.id, cursorId, pageDigest, accepted, duplicate } });
      tx.beforeCommit!(() => {
        currentAuthority();
        const finished = tx.getProjection<ExternalReadCommitment>('kernel.externalRead', commitment.id), job = tx.getProjection<Job>('job', boundary.jobId);
        if (!finished || finished.status !== 'completed' || finished.streamVersion !== commitment.streamVersion + 1 || finished.authorityDigest !== resolved.authorizationDigest
          || finished.startedFence !== boundary.fencingToken || !job || job.status !== 'completed' || job.fencingToken !== boundary.fencingToken
          || sha256(tx.getProjection(OPERATING.cursor, cursorId)) !== sha256(cursor)) throw new EnterpriseError('SALES_SOURCE_SETTLEMENT_CHANGED', 409);
      });
      return receipt;
    });
  }
  registerSources(adapter: EnterpriseSourceAdapter): void {
    for (const type of adapter.objectTypes) { if (this.sourceAdapters.has(type)) throw new EnterpriseError('SOURCE_ADAPTER_EXISTS', 503); this.sourceAdapters.set(type, adapter); }
  }
  sourceReference(tx: KernelTransaction, reference: EnterpriseProviderObjectReference, exact = false): EnterpriseProviderObjectReference {
    if (reference.tenantId !== this.bridge.snapshot(tx).tenantId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    const local = localSource(reference), adapter = this.sourceAdapters.get(local.objectType);
    return adapter ? adapter.current(tx, local) : executionBusinessObject(this.bridge.snapshot(tx).records, local, exact).reference;
  }
  sourceRelation(tx: KernelTransaction, reference: EnterpriseProviderObjectReference, salt: string): string {
    const local = localSource(reference), adapter = this.sourceAdapters.get(local.objectType);
    return adapter ? sha256([salt, adapter.current(tx, local)]) : executionRelationDigest(executionBusinessObject(this.bridge.snapshot(tx).records, local, false), salt);
  }
  async readSource(actor: EnterpriseActor, reference: EnterpriseProviderObjectReference, fields: readonly string[], query = '', maxBytes = 65536): Promise<JsonObject> {
    const local = localSource(reference), adapter = this.sourceAdapters.get(local.objectType);
    if (adapter) return adapter.read(actor, local, fields, query, maxBytes);
    return this.bridge.store.transact(actor.tenantId, tx => { this.sources(tx, actor, reference.workspaceId, [{ reference, fields }], true);
      const object = executionBusinessObject(this.bridge.snapshot(tx).records, reference); return JSON.parse(JSON.stringify(Object.fromEntries(fields.map(field => [field, object.value[field]])))) as JsonObject; });
  }
  record<T extends Versioned>(tx: KernelTransaction, namespace: string, value: T, actorId: string, type: string): T {
    tx.putProjection(namespace, namespace === OPERATING.policy ? policyKey(value.workspaceId, value.id) : value.id, value);
    appendKernelEvent(tx, { tenantId: value.tenantId, aggregateType: namespace, aggregateId: namespace === OPERATING.policy ? policyKey(value.workspaceId, value.id) : value.id, expectedStreamVersion: value.streamVersion - 1, type, actorId, generation: 0, correlationId: value.id, publicPayload: { workspaceId: value.workspaceId } });
    return value;
  }
  actor(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string, admin = false) {
    const snapshot = this.bridge.snapshot(tx);
    if (actor.tenantId !== snapshot.tenantId) throw new EnterpriseError('EXECUTION_PRINCIPAL_INVALID');
    return this.actorRecords(snapshot.records, actor, workspaceId, admin);
  }
  private actorRecords(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, admin = false) {
    const identity = reduceIdentityEvents(records);
    if (actor.principalId.startsWith('enterprise-system:') || actor.principalId.startsWith('enterprise-agent:')) throw new EnterpriseError('EXECUTION_PRINCIPAL_INVALID');
    const member = requireActor(identity, actor, false, this.now());
    if (!identity.workspaces.has(workspaceId)) throw new EnterpriseError('WORKSPACE_NOT_FOUND', 404);
    if (admin && !member.organizationAdmin) throw new EnterpriseError('ORGANIZATION_ADMIN_REQUIRED');
    return member;
  }
  sources(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string, sources: OperatingSources, exact = false): void {
    this.actor(tx, actor, workspaceId);
    const records = this.bridge.snapshot(tx).records;
    for (const source of sources) {
      if (source.reference.tenantId !== actor.tenantId || source.reference.workspaceId !== workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
      const local = localSource(source.reference), adapter = this.sourceAdapters.get(local.objectType);
      if (adapter) { adapter.current(tx, local); adapter.assertRead(tx, actor, local, source.fields); }
      else executionObjectAccess(records, actor, executionBusinessObject(records, local, exact), 'read', source.fields, this.now());
    }
  }
  currentPolicy(tx: KernelTransaction, policy: OperatingPolicy): EnterpriseActor {
    if (policy.status !== 'active' || Date.parse(policy.validUntil) <= Date.parse(this.now())) throw new EnterpriseError('POLICY_INACTIVE', 409);
    if (policy.sources.some(source => 'provider' in source.reference)) throw new EnterpriseError('SALES_DURABLE_AUTHORITY_REQUIRED', 409);
    const owner = { tenantId: policy.tenantId, principalId: policy.responsiblePrincipalId, sessionEpoch: policy.acceptedEpoch ?? 0 };
    this.sources(tx, owner, policy.workspaceId, policy.sources);
    const records = this.bridge.snapshot(tx).records;
    if (policy.permissionDigest !== executionPermissionDigest(records, owner.principalId, policy.workspaceId)
      || policy.sources.some((s, i) => this.sourceRelation(tx, s.reference, policy.salt) !== policy.relations[i])) throw new EnterpriseError('POLICY_AUTHORITY_CHANGED', 409);
    return owner;
  }
  private change<T>(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string, key: string, request: unknown, work: () => T): T {
    if (!text(key)) throw new EnterpriseError('IDEMPOTENCY_KEY_REQUIRED', 400);
    const id = sha256([actor.principalId, workspaceId, key]), digest = sha256(request), previous = tx.getProjection<{ digest: string; value: T }>(OPERATING.command, id);
    if (previous) { if (previous.digest !== digest) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409); return previous.value; }
    const value = work();
    this.record(tx, OPERATING.command, { id, tenantId: actor.tenantId, workspaceId, streamVersion: 1, digest, value }, actor.principalId, 'operating.command_recorded');
    return value;
  }
  private guard(tx: KernelTransaction, check: () => void): void { check(); tx.beforeCommit!(() => { check(); }); }
  async initializeWorkspace(tenantId: string, workspaceId: string, salesConnectionId?: string): Promise<void> {
    await this.bridge.store.transact(tenantId, tx => {
      const snapshot = this.bridge.snapshot(tx);
      const workspace = reduceIdentityEvents(snapshot.records).workspaces.get(workspaceId);
      if (!workspace) throw new EnterpriseError('WORKSPACE_NOT_FOUND', 404);
      const sources: Pick<OperatingSource, 'id' | 'kind'>[] = [{ id: 'builtin:' + workspaceId, kind: 'internal' }, { id: 'timer:' + workspaceId, kind: 'timer' }];
      if (salesConnectionId !== undefined) {
        const id = 'sales:' + salesConnectionId;
        if (workspace.mode !== 'sales' || !text(salesConnectionId) || !text(id)) throw new EnterpriseError('SOURCE_BINDING_CONFLICT', 409);
        sources.push({ id, kind: 'sales' });
      }
      for (const { id, kind } of sources) {
        const existing = tx.getProjection<SourceState>(OPERATING.source, id);
        if (existing) {
          if (kind === 'sales' && (existing.workspaceId !== workspaceId || existing.tenantId !== tenantId || existing.kind !== kind)) throw new EnterpriseError('SOURCE_BINDING_CONFLICT', 409);
          continue;
        }
        this.record(tx, OPERATING.source, { id, tenantId, workspaceId, kind, streamVersion: 1 }, 'enterprise-system:router', 'operating.source_registered');
        if (kind === 'internal') this.record(tx, OPERATING.cursor, { id, tenantId, workspaceId, cursor: String(snapshot.records.length), streamVersion: 1, failures: 0, nextPollAt: this.now() }, 'enterprise-system:router', 'operating.cursor_initialized');
      }
    });
  }
  async ingestBusinessChanges(tenantId: string, workspaceId: string): Promise<void> {
    await this.bridge.store.transact(tenantId, tx => {
      const source = tx.getProjection<SourceState>(OPERATING.source, 'builtin:' + workspaceId), cursor = tx.getProjection<OperatingCursor>(OPERATING.cursor, 'builtin:' + workspaceId);
      if (!source || !cursor || !/^\d+$/u.test(cursor.cursor ?? '')) throw new EnterpriseError('SOURCE_UNAVAILABLE', 409);
      const records = this.bridge.snapshot(tx).records, start = Number(cursor.cursor), end = Math.min(records.length, start + 100);
      if (!Number.isSafeInteger(start) || start > records.length) throw new EnterpriseError('SOURCE_CURSOR_INVALID', 503);
      if (start === end) return;
      const changed = enterpriseBusinessFacts(records.slice(start, end), tenantId, workspaceId), state = reduceBusinessEvents(enterpriseBusinessFacts(records, tenantId, workspaceId));
      const events: OperatingSourceEvent[] = [];
      for (const fact of changed) {
        const object = state.objects.get(businessObjectKey(fact.objectType, fact.objectId));
        if (object) events.push({ id: sha256([fact.objectType, fact.objectId, fact.expectedStreamVersion + 1]), type: 'business.changed', objectRefs: [object.reference], origin: fact.causation ? 'muniu' : 'external' });
      }
      this.route(tx, source, events);
      this.record(tx, OPERATING.cursor, { ...cursor, streamVersion: cursor.streamVersion + 1, cursor: String(end) }, 'enterprise-system:router', 'operating.cursor_advanced');
    });
  }
  registerSourceInTransaction(tx: KernelTransaction, actor: EnterpriseActor, input: OperatingSource): OperatingSource {
    if (!text(input.id) || !['web', 'internal', 'sales', 'wecom', 'timer'].includes(input.kind)) throw new EnterpriseError('SOURCE_INVALID', 400);
    this.guard(tx, () => { this.actor(tx, actor, input.workspaceId, true); if (input.tenantId !== actor.tenantId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH'); });
    const old = tx.getProjection<SourceState>(OPERATING.source, input.id);
    if (old) { const { streamVersion: _v, ...prior } = old; if (sha256(prior) !== sha256(input)) throw new EnterpriseError('SOURCE_BINDING_CONFLICT', 409); return old; }
    const source = this.record(tx, OPERATING.source, { ...input, streamVersion: 1 }, actor.principalId, 'operating.source_registered');
    // Push sources need a stable checkpoint even before their first accepted message.
    if (input.kind === 'wecom') this.record(tx, OPERATING.cursor, { ...input, cursor: null, streamVersion: 1,
      failures: 0, nextPollAt: this.now() }, actor.principalId, 'operating.cursor_initialized');
    return source;
  }
  async registerSource(actor: EnterpriseActor, key: string, input: OperatingSource): Promise<OperatingSource> {
    return this.bridge.store.transact(actor.tenantId, tx => {
      this.guard(tx, () => { this.actor(tx, actor, input.workspaceId, true); if (input.tenantId !== actor.tenantId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH'); });
      return this.change(tx, actor, input.workspaceId, key, ['source', input], () => this.registerSourceInTransaction(tx, actor, input));
    });
  }
  async writePolicy(actor: EnterpriseActor, workspaceId: string, key: string, raw: EnterpriseContractTypes['EnterpriseOperatingPolicyWrite']): Promise<PolicyView> {
    const input = parseEnterpriseContract('EnterpriseOperatingPolicyWrite', raw), salt = randomBytes(32).toString('hex');
    return this.bridge.store.transact(actor.tenantId, tx => {
      this.guard(tx, () => this.actor(tx, actor, workspaceId, true));
      return this.change(tx, actor, workspaceId, key, ['policy', input], () => {
        const previous = tx.getProjection<OperatingPolicy>(OPERATING.policy, policyKey(workspaceId, input.id));
        if ((previous?.streamVersion ?? 0) !== input.expectedStreamVersion) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        if (!reduceIdentityEvents(this.bridge.snapshot(tx).records).members.has(input.responsiblePrincipalId)) throw new EnterpriseError('MEMBER_UNAVAILABLE', 409);
        const validate = () => {
          if (Date.parse(input.validUntil) <= Date.parse(this.now())) throw new EnterpriseError('POLICY_EXPIRED', 409);
          if (input.work && (sha256(input.work.sources) !== sha256(input.sources) || Date.parse(input.work.budget.deadline) > Date.parse(input.validUntil))) throw new EnterpriseError('POLICY_WORK_SCOPE_INVALID', 409);
          if (input.sources.some(source => 'provider' in source.reference)) this.salesDefinition(tx, actor, workspaceId, input);
          else {
            for (const id of input.sourceIds) if (tx.getProjection<SourceState>(OPERATING.source, id)?.workspaceId !== workspaceId) throw new EnterpriseError('SOURCE_UNAVAILABLE', 409);
            for (const s of input.sources) { if (s.reference.tenantId !== actor.tenantId || s.reference.workspaceId !== workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH'); this.sourceReference(tx, s.reference, true); }
          }
        };
        this.guard(tx, validate);
        const { expectedStreamVersion, ...fields } = input;
        const value: OperatingPolicy = { ...fields, tenantId: actor.tenantId, workspaceId, streamVersion: expectedStreamVersion + 1, status: 'awaiting_acceptance', salt,
          relations: input.sources.some(source => 'provider' in source.reference)
            ? input.sources.map(source => sha256([salt, source, this.salesDefinition(tx, actor, workspaceId, input)]))
            : input.sources.map(s => this.sourceRelation(tx, s.reference, salt)) };
        this.record(tx, OPERATING.policy, value, actor.principalId, 'operating.policy_defined');
        return view(value);
      });
    });
  }
  async controlPolicy(actor: EnterpriseActor, workspaceId: string, id: string, command: 'accept' | 'pause' | 'close', expected: number, key: string): Promise<PolicyView> {
    if (!['accept', 'pause', 'close'].includes(command) || !Number.isSafeInteger(expected) || expected < 1) throw new EnterpriseError('INVALID_BODY', 400);
    actor = structuredClone(actor);
    const prepared = command === 'accept' ? await this.prepareSalesObservations(actor, workspaceId, id, expected, key) : undefined;
    return this.bridge.store.transact(actor.tenantId, tx => {
      const old = tx.getProjection<OperatingPolicy>(OPERATING.policy, policyKey(workspaceId, id));
      if (!old) throw new EnterpriseError('POLICY_NOT_FOUND', 404);
      const check = () => { const member = this.actor(tx, actor, workspaceId); if (command === 'accept') {
        if (old.responsiblePrincipalId !== actor.principalId) throw new EnterpriseError('POLICY_RESPONSIBLE_REQUIRED');
        if (old.sources.some(source => 'provider' in source.reference)) {
          if (!prepared || prepared.policyDigest !== sha256(old) || this.salesObservationAuthority(tx, actor, workspaceId, old) !== prepared.authority) throw new EnterpriseError('POLICY_AUTHORITY_CHANGED', 409);
        } else this.sources(tx, actor, workspaceId, old.sources);
        if (Date.parse(old.validUntil) <= Date.parse(this.now())) throw new EnterpriseError('POLICY_EXPIRED', 409);
      } else if (!member.organizationAdmin && old.responsiblePrincipalId !== actor.principalId) throw new EnterpriseError('POLICY_RESPONSIBLE_REQUIRED'); };
      this.guard(tx, check);
      return this.change(tx, actor, workspaceId, key, ['control', id, command, expected], () => {
        if (old.streamVersion !== expected) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        if (old.status === 'closed') throw new EnterpriseError('POLICY_CLOSED', 409);
        const value: OperatingPolicy = { ...old, streamVersion: expected + 1, status: command === 'accept' ? 'active' : command === 'pause' ? 'paused' : 'closed',
          ...(command === 'accept' ? { acceptedEpoch: actor.sessionEpoch, permissionDigest: executionPermissionDigest(this.bridge.snapshot(tx).records, actor.principalId, workspaceId),
            ...(prepared ? { externalObservations: prepared.observations, acceptedSalesAuthority: prepared.authority, reasonCode: 'SALES_DURABLE_AUTHORITY_REQUIRED' } : {}) } : {}) };
        this.record(tx, OPERATING.policy, value, actor.principalId, 'operating.policy_' + command);
        return view(value);
      });
    });
  }
  private availablePolicies(tx: KernelTransaction, source: OperatingSource): OperatingPolicy[] {
    const result: OperatingPolicy[] = [];
    for (const p of tx.listProjections<OperatingPolicy>(OPERATING.policy).filter(p => p.workspaceId === source.workspaceId && p.sourceIds.includes(source.id) && p.status === 'active')) {
      if (p.sources.some(item => 'provider' in item.reference)) continue;
      try { this.currentPolicy(tx, p); result.push(p); }
      catch (error) { if (!(error instanceof EnterpriseError)) throw error;
        this.record(tx, OPERATING.policy, { ...p, status: 'paused', reasonCode: error.code, streamVersion: p.streamVersion + 1 }, 'enterprise-system:router', 'operating.policy_suspended'); }
    }
    return result;
  }
  private route(tx: KernelTransaction, source: OperatingSource, events: readonly OperatingSourceEvent[], onlyPolicyId?: string): { accepted: number; duplicate: number } {
    const policies = this.availablePolicies(tx, source).filter(p => !onlyPolicyId || p.id === onlyPolicyId); let accepted = 0, duplicate = 0;
    for (const input of events) {
      if (!text(input.id) || !text(input.type) || !Array.isArray(input.objectRefs) || input.objectRefs.length < 1 || input.objectRefs.length > 100 || !['external', 'muniu'].includes(input.origin)
        || (input.sourceOccurredAt !== undefined && (typeof input.sourceOccurredAt !== 'string' || !Number.isFinite(Date.parse(input.sourceOccurredAt))))
        || (input.causedByOperationKey !== undefined && !text(input.causedByOperationKey)) || (input.causedByGoalId !== undefined && !text(input.causedByGoalId))
        || (input.message !== undefined && (typeof input.message !== 'string' || input.message.length > 12000))) throw new EnterpriseError('SOURCE_EVENT_INVALID', 400);
      for (const ref of input.objectRefs) { parseEnterpriseContract('EnterpriseProviderObjectReference', ref); if (ref.tenantId !== source.tenantId || ref.workspaceId !== source.workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH'); }
      const id = sha256(source.kind === 'sales' ? [source.tenantId, source.id, input.id] : [source.tenantId, source.id, input.id, input.type]);
      const digest = sha256(input), prior = tx.getProjection<OperatingTrigger>(OPERATING.trigger, id);
      if (prior) { if (prior.digest !== digest) throw new EnterpriseError('SOURCE_EVENT_CONFLICT', 409); duplicate++; continue; }
      let status: OperatingTrigger['status'] = input.origin === 'muniu' ? 'loop_filtered' : 'received';
      const identity = reduceIdentityEvents(this.bridge.snapshot(tx).records), sender = input.senderPrincipalId ? identity.members.get(input.senderPrincipalId) : undefined;
      if (status === 'received' && ((input.senderPrincipalId && sender?.status !== 'active') || (['web', 'wecom'].includes(source.kind) && !sender))) status = 'quarantined';
      const matches = status === 'received' ? policies.filter(p => p.eventTypes.includes(input.type) && input.objectRefs.every(r => p.sources.some(s => objectKey(s.reference) === objectKey(r)))) : [];
      const allowed: OperatingPolicy[] = [];
      for (const p of matches) {
        try { if (sender) this.sources(tx, { tenantId: source.tenantId, principalId: sender.id, sessionEpoch: sender.sessionEpoch }, source.workspaceId, p.sources); allowed.push(p); }
        catch (error) { if (!(error instanceof EnterpriseError)) throw error; }
      }
      const subscribed = tx.listProjections<OperatingSubscription>(OPERATING.subscription).some(s => s.goalId && s.status === 'active' && s.workspaceId === source.workspaceId && s.sourceIds.includes(source.id) && input.objectRefs.every(r => s.sources.some(item => objectKey(item.reference) === objectKey(r))));
      if (status === 'received' && !allowed.length && !subscribed) status = 'unauthorized';
      const trigger: OperatingTrigger = { id, tenantId: source.tenantId, workspaceId: source.workspaceId, streamVersion: 1, sourceId: source.id, sourceEventId: input.id, eventType: input.type, digest, objectRefs: input.objectRefs, status, receivedAt: this.now(), origin: input.origin,
        ...(input.sourceOccurredAt !== undefined ? { sourceOccurredAt: input.sourceOccurredAt } : {}),
        ...(input.causedByOperationKey !== undefined ? { causedByOperationKey: input.causedByOperationKey } : {}),
        ...(input.causedByGoalId !== undefined ? { causedByGoalId: input.causedByGoalId } : {}),
        ...(input.senderPrincipalId ? { senderPrincipalId: input.senderPrincipalId } : {}), ...(input.message ? { message: input.message } : {}) };
      this.record(tx, OPERATING.trigger, trigger, 'enterprise-system:router', 'operating.source_received'); accepted++;
      const deliveredPolicies = new Set<string>();
      if (status === 'received') for (const subscription of tx.listProjections<OperatingSubscription>(OPERATING.subscription).filter(s => s.workspaceId === source.workspaceId && s.sourceIds.includes(source.id) && s.status === 'active'
        && (source.kind !== 'wecom' || s.owner.principalId === input.senderPrincipalId)
        && input.objectRefs.every(r => s.sources.some(s => objectKey(s.reference) === objectKey(r))))) {
        try {
          const target = subscription.goalId ? tx.getProjection<{ scopeId?: string; status: string; owner: EnterpriseActor; spec: { budget: { deadline: string } } }>('enterprise-work.goal', subscription.goalId) : undefined;
          if (subscription.goalId && (!target || target.scopeId !== subscription.goalScopeId || target.owner.principalId !== subscription.owner.principalId || ['completed', 'cancelled', 'failed'].includes(target.status) || Date.parse(target.spec.budget.deadline) <= Date.parse(this.now()))) continue;
          const check = () => { this.sources(tx, subscription.owner, subscription.workspaceId, subscription.sources); if (sender) this.sources(tx, { tenantId: source.tenantId, principalId: sender.id, sessionEpoch: sender.sessionEpoch }, source.workspaceId, subscription.sources);
            if (Date.parse(subscription.validUntil) <= Date.parse(this.now()) || executionPermissionDigest(this.bridge.snapshot(tx).records, subscription.owner.principalId, subscription.workspaceId) !== subscription.permissionDigest) throw new EnterpriseError('SUBSCRIPTION_REVOKED', 409); };
          this.guard(tx, check);
          this.record(tx, OPERATING.subscription, { ...subscription, streamVersion: subscription.streamVersion + 1, triggerIds: [...subscription.triggerIds, id] }, 'enterprise-system:router', 'operating.subscription_delivered');
          if (target) { const original = tx.getProjection<OperatingBatch>(OPERATING.batch, subscription.batchId); if (original?.policyId) deliveredPolicies.add(original.policyId); }
        } catch (error) { if (!(error instanceof EnterpriseError)) throw error;
          this.record(tx, OPERATING.subscription, { ...subscription, streamVersion: subscription.streamVersion + 1, status: 'paused' }, 'enterprise-system:router', 'operating.subscription_suspended'); }
      }

      for (const p of allowed.filter(p => !deliveredPolicies.has(p.id))) {
        const owner = this.currentPolicy(tx, p), topic = sha256([p.id, p.streamVersion, source.id, ...input.objectRefs.map(objectKey).sort()]);
        const pending = tx.listProjections<OperatingBatch>(OPERATING.batch).find(b => b.workspaceId === p.workspaceId && b.topic === topic && b.status === 'pending');
        const batch: OperatingBatch = pending ? { ...pending, streamVersion: pending.streamVersion + 1, triggerIds: [...pending.triggerIds, id] } : {
          id: 'batch:' + sha256([topic, id]), tenantId: source.tenantId, workspaceId: source.workspaceId, streamVersion: 1, policyId: p.id, policyVersion: p.streamVersion,
          owner, permissionDigest: p.permissionDigest!, topic, triggerIds: [id], sources: p.sources, mode: p.mode, evaluation: p.evaluation, validUntil: p.validUntil, status: 'pending', priority: sender ? 'manual' : 'ordinary', createdAt: this.now() };
        this.record(tx, OPERATING.batch, batch, 'enterprise-system:router', 'operating.batch_queued');
        this.guard(tx, () => { this.currentPolicy(tx, p); if (sender) this.sources(tx, { tenantId: source.tenantId, principalId: sender.id, sessionEpoch: sender.sessionEpoch }, source.workspaceId, p.sources); });
      }
    }
    return { accepted, duplicate };
  }
  /** Called inside the protected transaction settling the connector's leased job. */
  admitWecomRequest(tx: KernelTransaction, source: OperatingSource, policy: OperatingPolicy,
    input: { sourceEventId: string; senderPrincipalId: string; message: string; messageId: string }): void {
    const stored = tx.getProjection<SourceState>(OPERATING.source, source.id);
    const active = tx.getProjection<OperatingPolicy>(OPERATING.policy, policyKey(source.workspaceId, policy.id));
    if (source.kind !== 'wecom' || stored?.kind !== 'wecom' || stored.workspaceId !== source.workspaceId || stored.tenantId !== source.tenantId
      || !active || sha256(active) !== sha256(policy) || !policy.sourceIds.includes(source.id) || !policy.eventTypes.includes('wecom.request')
      || this.currentPolicy(tx, active).principalId !== input.senderPrincipalId) throw new EnterpriseError('WECOM_POLICY_CHANGED', 409);
    const routed = this.route(tx, source, [{ id: input.sourceEventId, type: 'wecom.request', origin: 'external',
      senderPrincipalId: input.senderPrincipalId, message: input.message, objectRefs: active.sources.map(item => item.reference) }], active.id);
    if (routed.accepted !== 1) throw new EnterpriseError('WECOM_MESSAGE_CONFLICT', 409);
    const prior = tx.getProjection<OperatingCursor>(OPERATING.cursor, source.id);
    this.record(tx, OPERATING.cursor, { ...source, streamVersion: (prior?.streamVersion ?? 0) + 1,
      cursor: input.messageId, failures: 0, nextPollAt: new Date(Date.parse(this.now()) + 300_000).toISOString() },
    'enterprise-system:router', 'operating.cursor_advanced');
  }
  /** The composition root gives this port only to an authenticated, tenant-bound adapter. */
  ingress(binding: OperatingSource) {
    const source = structuredClone(binding);
    const bound = (tx: KernelTransaction) => { const stored = tx.getProjection<SourceState>(OPERATING.source, source.id); if (!stored || stored.tenantId !== source.tenantId || stored.workspaceId !== source.workspaceId || stored.kind !== source.kind) throw new EnterpriseError('SOURCE_BINDING_CONFLICT', 409); };
    const cursor = async (): Promise<OperatingCursor> => this.bridge.store.transact(source.tenantId, tx => { bound(tx); return tx.getProjection<OperatingCursor>(OPERATING.cursor, source.id) ?? { ...source, streamVersion: 0, cursor: null, nextPollAt: this.now(), failures: 0 }; });
    const receive = async (input: { expectedCursor: string | null; nextCursor: string; events: readonly OperatingSourceEvent[] }, pollLease?: number) => {
      if (source.kind === 'wecom') throw new EnterpriseError('WECOM_AUTHENTICATED_INGRESS_REQUIRED', 403);
      if (!text(input.nextCursor) || (input.expectedCursor !== null && !text(input.expectedCursor)) || !Array.isArray(input.events) || input.events.length > 100) throw new EnterpriseError('SOURCE_BATCH_INVALID', 400);
      return this.bridge.store.transact(source.tenantId, tx => {
        bound(tx);
        const requestId = sha256(['source-batch', source.id, input, pollLease ?? null]), prior = tx.getProjection<{ value: { accepted: number; duplicate: number } }>(OPERATING.command, requestId);
        if (prior) return prior.value;
        const previous = tx.getProjection<OperatingCursor>(OPERATING.cursor, source.id);
        if (pollLease !== undefined && previous?.pollLease !== pollLease) throw new EnterpriseError('SOURCE_LEASE_STALE', 409);
        if ((previous?.cursor ?? null) !== input.expectedCursor) throw new EnterpriseError('SOURCE_CURSOR_CONFLICT', 409);
        if (input.events.length && input.nextCursor === input.expectedCursor) throw new EnterpriseError('SOURCE_CURSOR_NOT_ADVANCED', 409);
        const value = this.route(tx, source, input.events);
        this.record(tx, OPERATING.cursor, { id: source.id, tenantId: source.tenantId, workspaceId: source.workspaceId, streamVersion: (previous?.streamVersion ?? 0) + 1, cursor: input.nextCursor, failures: 0, nextPollAt: new Date(Date.parse(this.now()) + 300_000).toISOString() }, 'enterprise-system:router', 'operating.cursor_advanced');
        this.record(tx, OPERATING.command, { id: requestId, tenantId: source.tenantId, workspaceId: source.workspaceId, streamVersion: 1, value }, 'enterprise-system:router', 'operating.batch_received');
        return value;
      });
    };
    const receiveSalesChanges = async (expectedCursor: string | null, raw: unknown) => {
      const page = parseEnterpriseContract('EnterpriseProviderChanges', raw), events = normalizeSalesSourceEvents(source, page);
      return receive({ expectedCursor, nextCursor: page.nextCursor, events });
    };
    const poll = async (read: (cursor: string | null, signal: AbortSignal) => Promise<{ nextCursor: string; events: readonly OperatingSourceEvent[] }>) => {
      if (source.kind !== 'sales') throw new EnterpriseError('SOURCE_POLL_NOT_SUPPORTED', 409);
      const claim = await this.bridge.store.transact(source.tenantId, tx => {
        bound(tx); const old = tx.getProjection<OperatingCursor>(OPERATING.cursor, source.id);
        if (old && Date.parse(old.nextPollAt) > Date.parse(this.now())) return undefined;
        const next: OperatingCursor = { ...source, streamVersion: (old?.streamVersion ?? 0) + 1, cursor: old?.cursor ?? null, failures: old?.failures ?? 0,
          pollLease: (old?.streamVersion ?? 0) + 1, nextPollAt: new Date(Date.parse(this.now()) + 90_000).toISOString() };
        return this.record(tx, OPERATING.cursor, next, 'enterprise-system:poller', 'operating.poll_claimed');
      });
      if (!claim) return { status: 'idle' as const };
      const signal = AbortSignal.timeout(60_000);
      try {
        const result = await read(claim.cursor, signal); signal.throwIfAborted();
        await receive({ expectedCursor: claim.cursor, ...result }, claim.pollLease);
        return { status: 'received' as const };
      } catch {
        await this.bridge.store.transact(source.tenantId, tx => {
          bound(tx); const old = tx.getProjection<OperatingCursor>(OPERATING.cursor, source.id);
          if (!old || old.pollLease !== claim.pollLease) return;
          const { pollLease: _lease, ...prior } = old;
          this.record(tx, OPERATING.cursor, { ...prior, streamVersion: old.streamVersion + 1, failures: Math.min(30, old.failures + 1),
            nextPollAt: new Date(Date.parse(this.now()) + Math.min(3_600_000, 300_000 * 2 ** Math.min(4, old.failures))).toISOString() }, 'enterprise-system:poller', 'operating.poll_deferred');
        });
        return { status: 'failed' as const };
      }
    };
    return { cursor, receive: (input: Parameters<typeof receive>[0]) => receive(input), receiveSalesChanges, poll };
  }
  async tick(tenantId: string, workspaceId: string): Promise<void> {
    await this.bridge.store.transact(tenantId, tx => {
      const minute = Math.floor(Date.parse(this.now()) / 60_000), tick = tx.getProjection<{ minute: number; streamVersion: number }>('operating.tick', workspaceId);
      if (tick && tick.minute >= minute) return;
      for (const source of tx.listProjections<SourceState>(OPERATING.source).filter(s => s.workspaceId === workspaceId)) {
        const policies = this.availablePolicies(tx, source);
        if (source.kind !== 'timer') continue;
        for (const policy of policies.filter(p => p.intervalMinutes && p.eventTypes.includes('timer.due'))) {
          const period = Math.floor(minute / policy.intervalMinutes!), id = policyKey(workspaceId, policy.id + ':' + policy.streamVersion);
          const prior = tx.getProjection<Versioned & { period: number; digest: string }>('operating.timer', id);
          if (prior && prior.period >= period) continue;
          const refs = policy.sources.map(s => this.sourceReference(tx, s.reference)), digest = sha256(refs);
          if (prior?.digest !== digest) this.route(tx, source, [{ id: id + ':' + period, type: 'timer.due', objectRefs: refs, origin: 'external' }], policy.id);
          this.record(tx, 'operating.timer', { id, tenantId, workspaceId, streamVersion: (prior?.streamVersion ?? 0) + 1, period, digest }, 'enterprise-system:timer', 'operating.timer_checked');
        }
      }
      this.record(tx, 'operating.tick', { id: workspaceId, tenantId, workspaceId, streamVersion: (tick?.streamVersion ?? 0) + 1, minute }, 'enterprise-system:timer', 'operating.tick_checked');
    });
  }
  async subscribe(actor: EnterpriseActor, workspaceId: string, batchId: string, expected: number, key: string): Promise<{ subscriptionId: string }> {
    return this.bridge.store.transact(actor.tenantId, tx => {
      const batch = tx.getProjection<OperatingBatch>(OPERATING.batch, batchId);
      if (!batch || batch.workspaceId !== workspaceId || batch.owner.principalId !== actor.principalId) throw new EnterpriseError('BATCH_NOT_FOUND', 404);
      this.guard(tx, () => { this.sources(tx, actor, workspaceId, batch.sources); if (Date.parse(batch.validUntil) <= Date.parse(this.now())) throw new EnterpriseError('EVALUATION_EXPIRED', 409); });
      return this.change(tx, actor, workspaceId, key, ['subscribe', batchId, expected], () => {
        if (batch.streamVersion !== expected) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        const id = 'subscription:' + batchId, old = tx.getProjection<OperatingSubscription>(OPERATING.subscription, id);
        if (old) throw new EnterpriseError('SUBSCRIPTION_EXISTS', 409);
        const sourceIds = [...new Set(batch.triggerIds.map(id => tx.getProjection<OperatingTrigger>(OPERATING.trigger, id)!.sourceId))];
        this.record(tx, OPERATING.subscription, { id, tenantId: actor.tenantId, workspaceId, streamVersion: 1, batchId, owner: batch.owner, permissionDigest: executionPermissionDigest(this.bridge.snapshot(tx).records, actor.principalId, workspaceId), sources: batch.sources, sourceIds, triggerIds: [], validUntil: batch.validUntil, status: 'active' }, actor.principalId, 'operating.subscription_created');
        return { subscriptionId: id };
      });
    });
  }
  async updates(actor: EnterpriseActor, workspaceId: string, batchId: string): Promise<{ triggerIds: readonly string[] }> {
    return this.bridge.store.transact(actor.tenantId, tx => {
      const subscription = tx.getProjection<OperatingSubscription>(OPERATING.subscription, 'subscription:' + batchId);
      if (!subscription || subscription.workspaceId !== workspaceId) throw new EnterpriseError('SUBSCRIPTION_NOT_FOUND', 404);
      this.guard(tx, () => { this.sources(tx, actor, workspaceId, subscription.sources); });
      return { triggerIds: subscription.triggerIds };
    });
  }
  async submit(actor: EnterpriseActor, workspaceId: string, key: string, raw: EnterpriseContractTypes['EnterpriseOperatingRequest']): Promise<{ batchId: string; streamVersion: number }> {
    const input = parseEnterpriseContract('EnterpriseOperatingRequest', raw);
    return this.bridge.store.transact(actor.tenantId, tx => {
      this.guard(tx, () => { this.sources(tx, actor, workspaceId, input.sources); });
      return this.change(tx, actor, workspaceId, key, ['manual', input], () => {
        this.guard(tx, () => { this.sources(tx, actor, workspaceId, input.sources, true); if (Date.parse(input.validUntil) <= Date.parse(this.now())) throw new EnterpriseError('EVALUATION_EXPIRED', 409); });
        const id = sha256([actor.tenantId, actor.principalId, workspaceId, key]), sourceId = 'web:' + actor.principalId;
        this.record(tx, OPERATING.trigger, { id, tenantId: actor.tenantId, workspaceId, streamVersion: 1, sourceId, sourceEventId: key, eventType: 'manual.request', digest: sha256(input), objectRefs: input.sources.map(s => s.reference), status: 'received', receivedAt: this.now(), senderPrincipalId: actor.principalId, message: input.message }, actor.principalId, 'operating.manual_request_received');
        const batch: OperatingBatch = { id: 'batch:' + id, tenantId: actor.tenantId, workspaceId, streamVersion: 1, owner: { tenantId: actor.tenantId, principalId: actor.principalId, sessionEpoch: actor.sessionEpoch }, permissionDigest: executionPermissionDigest(this.bridge.snapshot(tx).records, actor.principalId, workspaceId), topic: sha256([actor.principalId, key]), triggerIds: [id], sources: input.sources, mode: 'execute', evaluation: input.evaluation, validUntil: input.validUntil, status: 'pending', priority: 'manual', createdAt: this.now() };
        this.record(tx, OPERATING.batch, batch, actor.principalId, 'operating.batch_queued');
        return { batchId: batch.id, streamVersion: batch.streamVersion };
      });
    });
  }
  async cancel(actor: EnterpriseActor, workspaceId: string, id: string, expected: number, key: string): Promise<{ batchId: string; streamVersion: number; status: OperatingBatch['status'] }> {
    return this.bridge.store.transact(actor.tenantId, tx => {
      const member = this.actor(tx, actor, workspaceId), batch = tx.getProjection<OperatingBatch>(OPERATING.batch, id);
      if (!batch || batch.workspaceId !== workspaceId || (!member.organizationAdmin && batch.owner.principalId !== actor.principalId)) throw new EnterpriseError('BATCH_NOT_FOUND', 404);
      this.guard(tx, () => { this.actor(tx, actor, workspaceId); });
      return this.change(tx, actor, workspaceId, key, ['cancel', id, expected], () => {
        if (batch.streamVersion !== expected) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        if (['evaluated', 'blocked'].includes(batch.status)) throw new EnterpriseError('BATCH_ALREADY_FINISHED', 409);
        const current = batch.attemptId ? tx.getProjection<{ status: string }>('operating.evaluation', batch.attemptId) : undefined;
        const status = current && ['committed', 'needs_reconciliation'].includes(current.status) ? 'needs_reconciliation' as const : 'cancelled' as const;
        this.record(tx, OPERATING.batch, { ...batch, status, cancelRequested: true, streamVersion: batch.streamVersion + 1 }, actor.principalId, 'operating.batch_cancel_requested');
        return { batchId: id, streamVersion: batch.streamVersion + 1, status };
      });
    });
  }
  async inspect(actor: EnterpriseActor, workspaceId: string) {
    return this.bridge.store.transact(actor.tenantId, tx => {
      const member = this.actor(tx, actor, workspaceId);
      const visible = (sources: OperatingSources) => { try { this.sources(tx, actor, workspaceId, sources); return true; } catch { return false; } };
      const batches = tx.listProjections<OperatingBatch>(OPERATING.batch).filter(b => b.workspaceId === workspaceId && (member.organizationAdmin || visible(b.sources))).map(b => ({ id: b.id, streamVersion: b.streamVersion, status: b.status, triggerIds: b.triggerIds, ...(b.reasonCode ? { reasonCode: b.reasonCode } : {}) }));
      const ids = new Set(batches.flatMap(b => b.triggerIds));
      const triggers = tx.listProjections<OperatingTrigger | LeasedSalesTrigger>(OPERATING.trigger)
        .filter(t => t.workspaceId === workspaceId && !('policyId' in t) && (member.organizationAdmin || ids.has(t.id)))
        .map(t => ({ id: t.id, sourceEventId: t.sourceEventId, status: t.status }));
      const policies = tx.listProjections<OperatingPolicy>(OPERATING.policy).filter(p => p.workspaceId === workspaceId && (member.organizationAdmin || (p.responsiblePrincipalId === actor.principalId && visible(p.sources)))).map(view);
      this.guard(tx, () => this.actor(tx, actor, workspaceId));
      const sources = tx.listProjections<SourceState>(OPERATING.source).filter(s => s.workspaceId === workspaceId).map(({ streamVersion: _v, ...source }) => source);
      return { sources: sources.slice(-100), policies: policies.slice(-100), triggers: triggers.slice(-100), batches: batches.slice(-100), hasMore: [sources, policies, triggers, batches].some(rows => rows.length > 100) };
    });
  }
}
