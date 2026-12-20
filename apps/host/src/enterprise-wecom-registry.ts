// SPDX-License-Identifier: Apache-2.0
import { parseEnterpriseContract, type EnterpriseContractTypes, type Job } from '@mn/contracts';
import { appendKernelEvent, sha256, type KernelStore, type KernelTransaction } from '@mn/kernel';
import { EnterpriseError, reduceIdentityEvents, requireActor, type EnterpriseActor } from '@mn/enterprise-services';
import type { EnterpriseEventRepository } from './enterprise-event-repository.js';
import { EnterpriseKernelBridge } from './enterprise-kernel-bridge.js';

export const WECOM_CONNECTION_JOB_KIND = 'enterprise.wecom.connection';
const namespaces = { connection: 'wecom.connection', mapping: 'wecom.member_mapping', command: 'wecom.command' } as const;
interface Versioned { readonly id: string; readonly tenantId: string; readonly workspaceId: string; readonly streamVersion: number; }
export type WecomConnectionView = EnterpriseContractTypes['WecomConnectionView'];
export type WecomMemberMappingView = EnterpriseContractTypes['WecomMemberMappingView'];
interface Connection extends WecomConnectionView { readonly credentialRef: string; readonly jobId?: string; }
interface Command<T> extends Versioned { readonly requestDigest: string; readonly value: T; }
export interface WecomConnectionLease { readonly jobId: string; readonly workerId: string; readonly fencingToken: number; readonly configurationVersion: number; readonly credentialVersion: number; }
export interface WecomResolvedMember { readonly actor: EnterpriseActor; readonly mappingId: string; readonly mappingVersion: number; }
const connectionKey = (workspaceId: string, id: string) => sha256([workspaceId, id]);
const mappingKey = (workspaceId: string, id: string, userId: string) => sha256([workspaceId, id, userId]);
const token = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value && !/[\u0000-\u0020\u007f]/u.test(value);
const view = (value: Connection): WecomConnectionView => ({ id: value.id, tenantId: value.tenantId, workspaceId: value.workspaceId,
  streamVersion: value.streamVersion, corpId: value.corpId, botId: value.botId, credentialVersion: value.credentialVersion, enabled: value.enabled });

/** Private Host control plane. Transport and notification execution remain separate from registry admission. */
export class EnterpriseWecomRegistry {
  readonly bridge: EnterpriseKernelBridge;
  constructor(readonly options: { store: KernelStore; repository: EnterpriseEventRepository; now?: () => string; bridge?: EnterpriseKernelBridge;
    registerSource?: (tx: KernelTransaction, actor: EnterpriseActor, connection: WecomConnectionView) => void }) {
    if (options.bridge && (options.bridge.options.store !== options.store || options.bridge.options.repository !== options.repository))
      throw new EnterpriseError('WECOM_TRANSACTION_SCOPE_MISMATCH', 503);
    this.bridge = options.bridge ?? new EnterpriseKernelBridge(options);
  }
  private now(): string {
    const value = this.options.now?.() ?? new Date().toISOString();
    if (!Number.isFinite(Date.parse(value))) throw new EnterpriseError('WECOM_CLOCK_INVALID', 503);
    return new Date(value).toISOString();
  }
  private identity(tx: KernelTransaction, tenantId: string, workspaceId: string) {
    const snapshot = this.bridge.snapshot(tx);
    if (snapshot.tenantId !== tenantId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    const identity = reduceIdentityEvents(snapshot.records);
    if (!identity.organization || identity.organization.id !== tenantId) throw new EnterpriseError('ORGANIZATION_NOT_FOUND', 404);
    const workspace = identity.workspaces.get(workspaceId);
    if (!workspace || workspace.tenantId !== tenantId) throw new EnterpriseError('WORKSPACE_NOT_FOUND', 404);
    return identity;
  }
  private administrator(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string): void {
    const member = requireActor(this.identity(tx, actor.tenantId, workspaceId), actor, false, this.now());
    if (!member.organizationAdmin) throw new EnterpriseError('ORGANIZATION_ADMIN_REQUIRED');
  }
  private guard(tx: KernelTransaction, check: () => void): void { check(); tx.beforeCommit!(() => { check(); }); }
  private capability(tx: KernelTransaction): void {
    if (typeof tx.claimExclusiveResource !== 'function') throw new EnterpriseError('WECOM_GLOBAL_OWNERSHIP_UNAVAILABLE', 503);
  }
  private currentConnection(tx: KernelTransaction, tenantId: string, workspaceId: string, id: string): Connection {
    this.identity(tx, tenantId, workspaceId);
    const value = tx.getProjection<Connection>(namespaces.connection, connectionKey(workspaceId, id));
    if (!value || value.id !== id || value.tenantId !== tenantId || value.workspaceId !== workspaceId) throw new EnterpriseError('WECOM_CONNECTION_NOT_FOUND', 404);
    return value;
  }
  private record<T extends Versioned>(tx: KernelTransaction, namespace: string, key: string, value: T, actorId: string, type: string): T {
    tx.putProjection(namespace, key, value);
    appendKernelEvent(tx, { tenantId: value.tenantId, aggregateType: namespace, aggregateId: key, expectedStreamVersion: value.streamVersion - 1,
      type, actorId, generation: 0, correlationId: key, publicPayload: { workspaceId: value.workspaceId } });
    return value;
  }
  private command<T>(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string, key: string, input: unknown, work: () => T): T {
    if (!token(key)) throw new EnterpriseError('IDEMPOTENCY_KEY_REQUIRED', 400);
    const id = sha256([actor.principalId, workspaceId, key]), requestDigest = sha256(input), previous = tx.getProjection<Command<T>>(namespaces.command, id);
    if (previous) {
      if (previous.tenantId !== actor.tenantId || previous.workspaceId !== workspaceId || previous.requestDigest !== requestDigest) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
      return structuredClone(previous.value);
    }
    const value = work();
    this.record(tx, namespaces.command, id, { id, tenantId: actor.tenantId, workspaceId, streamVersion: 1, requestDigest, value }, actor.principalId, 'wecom.command_recorded');
    return structuredClone(value);
  }
  private invalidateConnectionJob(tx: KernelTransaction, connection: Connection, actorId: string): void {
    if (!connection.jobId) return;
    const job = tx.getProjection<Job>('job', connection.jobId);
    if (!job || job.tenantId !== connection.tenantId || job.workspaceId !== connection.workspaceId || job.kind !== WECOM_CONNECTION_JOB_KIND || job.payload.connectionId !== connection.id) throw new EnterpriseError('WECOM_JOB_INVALID', 503);
    if (!['available', 'leased'].includes(job.status)) return;
    if (!tx.invalidateJob) throw new EnterpriseError('WECOM_JOB_INVALIDATION_UNAVAILABLE', 503);
    const now = this.now(), invalidated = tx.invalidateJob({ jobId: job.id, reason: { code: 'WECOM_CONFIGURATION_CHANGED' }, occurredAt: now });
    const { leaseOwner: _owner, leaseExpiresAt: _expires, ...previous } = job;
    tx.putProjection('job', job.id, { ...previous, status: 'failed', fencingToken: invalidated.fencingToken, streamVersion: job.streamVersion + 1, updatedAt: now });
    appendKernelEvent(tx, { tenantId: connection.tenantId, aggregateType: 'job', aggregateId: job.id, expectedStreamVersion: job.streamVersion,
      type: 'job.failed', actorId, generation: 0, correlationId: connectionKey(connection.workspaceId, connection.id), publicPayload: { status: 'failed', code: 'WECOM_CONFIGURATION_CHANGED' } });
  }
  private enqueueConnectionJob(tx: KernelTransaction, connection: WecomConnectionView, actorId: string): string {
    const now = this.now(), id = 'wecom-connection:' + sha256([connection.tenantId, connection.workspaceId, connection.id, connection.streamVersion]);
    const job: Job = { id, tenantId: connection.tenantId, workspaceId: connection.workspaceId, streamVersion: 1, kind: WECOM_CONNECTION_JOB_KIND,
      payload: { connectionId: connection.id, configurationVersion: connection.streamVersion, credentialVersion: connection.credentialVersion },
      status: 'available', attempts: 0, availableAt: now, fencingToken: 0, idempotencyKey: id, createdAt: now, updatedAt: now };
    tx.putJob(job); tx.putProjection('job', id, job);
    appendKernelEvent(tx, { tenantId: connection.tenantId, aggregateType: 'job', aggregateId: id, expectedStreamVersion: 0, type: 'job.created',
      actorId, generation: 0, correlationId: connectionKey(connection.workspaceId, connection.id), publicPayload: { workspaceId: connection.workspaceId, kind: job.kind, status: 'available' } });
    return id;
  }
  async configure(actor: EnterpriseActor, workspaceId: string, key: string, raw: EnterpriseContractTypes['WecomConnectionWrite']): Promise<WecomConnectionView> {
    const input = parseEnterpriseContract('WecomConnectionWrite', raw);
    if (!token(input.corpId) || !token(input.botId)) throw new EnterpriseError('WECOM_CONNECTION_INVALID', 400);
    return this.bridge.store.transact(actor.tenantId, tx => {
      this.guard(tx, () => this.administrator(tx, actor, workspaceId)); this.capability(tx);
      return this.command(tx, actor, workspaceId, key, ['configure', input], () => {
        const id = connectionKey(workspaceId, input.id), old = tx.getProjection<Connection>(namespaces.connection, id);
        if ((old?.streamVersion ?? 0) !== input.expectedStreamVersion) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        if (old && (old.tenantId !== actor.tenantId || old.workspaceId !== workspaceId || old.id !== input.id)) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
        if (old && (old.corpId !== input.corpId || old.botId !== input.botId)) throw new EnterpriseError('WECOM_BOT_BINDING_IMMUTABLE', 409);
        try { tx.claimExclusiveResource!({ namespace: 'wecom.bot', resourceKey: sha256(['wecom', input.corpId, input.botId]), ownerAggregateType: namespaces.connection, ownerAggregateId: id, actorId: actor.principalId, occurredAt: this.now() }); }
        catch (error) { if (error instanceof Error && 'code' in error && error.code === 'EXCLUSIVE_RESOURCE_CONFLICT') throw new EnterpriseError('WECOM_BOT_ALREADY_BOUND', 409); throw error; }
        if (old) this.invalidateConnectionJob(tx, old, actor.principalId);
        const value: Connection = { id: input.id, tenantId: actor.tenantId, workspaceId, streamVersion: input.expectedStreamVersion + 1, corpId: input.corpId,
          botId: input.botId, credentialRef: input.credentialRef, credentialVersion: old ? old.credentialVersion + Number(old.credentialRef !== input.credentialRef) : 1, enabled: input.enabled };
        const connection = input.enabled ? { ...value, jobId: this.enqueueConnectionJob(tx, value, actor.principalId) } : value;
        this.record(tx, namespaces.connection, id, connection, actor.principalId, 'wecom.connection_configured');
        if (connection.enabled) this.options.registerSource?.(tx, actor, view(connection));
        return view(connection);
      });
    }).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'EXCLUSIVE_RESOURCE_CONFLICT')
        throw new EnterpriseError('WECOM_BOT_ALREADY_BOUND', 409);
      throw error;
    });
  }
  async get(actor: EnterpriseActor, workspaceId: string, id: string): Promise<WecomConnectionView> {
    return this.bridge.store.transact(actor.tenantId, tx => {
      const evaluate = () => { this.administrator(tx, actor, workspaceId); return view(this.currentConnection(tx, actor.tenantId, workspaceId, id)); };
      const value = evaluate(); tx.beforeCommit!(() => { if (sha256(evaluate()) !== sha256(value)) throw new EnterpriseError('WECOM_CONFIGURATION_CHANGED', 409); }); return value;
    });
  }
  async bindMember(actor: EnterpriseActor, workspaceId: string, connectionId: string, key: string, raw: EnterpriseContractTypes['WecomMemberMappingWrite']): Promise<WecomMemberMappingView> {
    const input = parseEnterpriseContract('WecomMemberMappingWrite', raw);
    if (!token(input.userId)) throw new EnterpriseError('WECOM_MEMBER_MAPPING_INVALID', 400);
    let admittedIdentity: string | undefined;
    return this.bridge.store.transact(actor.tenantId, tx => {
      this.guard(tx, () => this.administrator(tx, actor, workspaceId)); this.capability(tx);
      const connection = this.currentConnection(tx, actor.tenantId, workspaceId, connectionId);
      return this.command(tx, actor, workspaceId, key, ['bind-member', connectionId, input], () => {
        const id = mappingKey(workspaceId, connectionId, input.userId), old = tx.getProjection<WecomMemberMappingView>(namespaces.mapping, id);
        if ((old?.streamVersion ?? 0) !== input.expectedStreamVersion) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        const member = this.identity(tx, actor.tenantId, workspaceId).members.get(input.principalId);
        if (!member || member.tenantId !== actor.tenantId || member.status !== 'active' || member.id.startsWith('enterprise-system:') || member.id.startsWith('enterprise-agent:')) throw new EnterpriseError('MEMBER_UNAVAILABLE');
        const identity = sha256([member.issuer, member.subject, member.sessionEpoch]);
        if (admittedIdentity !== undefined && admittedIdentity !== identity) throw new EnterpriseError('WECOM_MEMBER_IDENTITY_CHANGED', 409); admittedIdentity = identity;
        const value: WecomMemberMappingView = { id, tenantId: actor.tenantId, workspaceId, streamVersion: input.expectedStreamVersion + 1,
          connectionId, corpId: connection.corpId, botId: connection.botId, userId: input.userId, principalId: member.id,
          issuer: member.issuer, subject: member.subject, sessionEpoch: member.sessionEpoch, status: 'active' };
        return this.record(tx, namespaces.mapping, id, value, actor.principalId, 'wecom.member_mapped');
      });
    });
  }
  async revokeMember(actor: EnterpriseActor, workspaceId: string, connectionId: string, userId: string, expectedStreamVersion: number, key: string): Promise<WecomMemberMappingView> {
    parseEnterpriseContract('WecomMemberMappingRevoke', { expectedStreamVersion });
    if (!token(userId)) throw new EnterpriseError('WECOM_MEMBER_MAPPING_INVALID', 400);
    return this.bridge.store.transact(actor.tenantId, tx => {
      this.guard(tx, () => this.administrator(tx, actor, workspaceId)); this.capability(tx); this.currentConnection(tx, actor.tenantId, workspaceId, connectionId);
      return this.command(tx, actor, workspaceId, key, ['revoke-member', connectionId, userId, expectedStreamVersion], () => {
        const id = mappingKey(workspaceId, connectionId, userId), old = tx.getProjection<WecomMemberMappingView>(namespaces.mapping, id);
        if (!old || old.tenantId !== actor.tenantId || old.workspaceId !== workspaceId || old.connectionId !== connectionId) throw new EnterpriseError('WECOM_MEMBER_MAPPING_UNAVAILABLE', 409);
        if (old.streamVersion !== expectedStreamVersion) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        if (old.status !== 'active') throw new EnterpriseError('WECOM_MEMBER_MAPPING_UNAVAILABLE', 409);
        return this.record(tx, namespaces.mapping, id, { ...old, streamVersion: expectedStreamVersion + 1, status: 'revoked' as const }, actor.principalId, 'wecom.member_mapping_revoked');
      });
    });
  }
  memberInTransaction(tx: KernelTransaction, tenantId: string, workspaceId: string, connectionId: string, corpId: string, userId: string): WecomResolvedMember {
    this.capability(tx);
    const connection = this.currentConnection(tx, tenantId, workspaceId, connectionId), mapping = tx.getProjection<WecomMemberMappingView>(namespaces.mapping, mappingKey(workspaceId, connectionId, userId));
    if (!connection.enabled || corpId !== connection.corpId || !mapping || mapping.status !== 'active' || mapping.tenantId !== tenantId || mapping.workspaceId !== workspaceId
      || mapping.connectionId !== connectionId || mapping.corpId !== corpId || mapping.botId !== connection.botId || mapping.userId !== userId) throw new EnterpriseError('WECOM_MEMBER_MAPPING_UNAVAILABLE', 403);
    const actor: EnterpriseActor = { tenantId, principalId: mapping.principalId, sessionEpoch: mapping.sessionEpoch };
    try {
      const member = requireActor(this.identity(tx, tenantId, workspaceId), actor, false, this.now());
      if (member.issuer !== mapping.issuer || member.subject !== mapping.subject) throw new EnterpriseError('WECOM_MEMBER_MAPPING_UNAVAILABLE', 403);
    } catch { throw new EnterpriseError('WECOM_MEMBER_MAPPING_UNAVAILABLE', 403); }
    return { actor, mappingId: mapping.id, mappingVersion: mapping.streamVersion };
  }
  async resolveMember(tenantId: string, workspaceId: string, connectionId: string, corpId: string, userId: string): Promise<WecomResolvedMember> {
    return this.bridge.store.transact(tenantId, tx => {
      const evaluate = () => this.memberInTransaction(tx, tenantId, workspaceId, connectionId, corpId, userId);
      const value = evaluate();
      tx.beforeCommit!(() => { if (sha256(evaluate()) !== sha256(value)) throw new EnterpriseError('WECOM_MEMBER_MAPPING_UNAVAILABLE', 403); });
      return value;
    });
  }
  connectionInTransaction(tx: KernelTransaction, tenantId: string, workspaceId: string, connectionId: string, lease: WecomConnectionLease): WecomConnectionView {
    this.capability(tx);
    const connection = this.currentConnection(tx, tenantId, workspaceId, connectionId), job = tx.getProjection<Job>('job', lease.jobId);
    if (!connection.enabled || connection.streamVersion !== lease.configurationVersion || connection.credentialVersion !== lease.credentialVersion || connection.jobId !== lease.jobId
      || !job || job.tenantId !== tenantId || job.workspaceId !== workspaceId || job.kind !== WECOM_CONNECTION_JOB_KIND || job.payload.connectionId !== connectionId
      || job.payload.configurationVersion !== connection.streamVersion || job.payload.credentialVersion !== connection.credentialVersion) throw new EnterpriseError('WECOM_CONNECTION_LEASE_STALE', 409);
    if (!tx.assertJobLease) throw new EnterpriseError('WECOM_JOB_LEASE_UNAVAILABLE', 503);
    tx.assertJobLease({ jobId: lease.jobId, workerId: lease.workerId, fencingToken: lease.fencingToken, occurredAt: this.now() });
    return view(connection);
  }
  /** Private lookup for the holder of the current job. The administrator view never exposes this reference. */
  async credentialScope(tenantId: string, workspaceId: string, connectionId: string, lease: WecomConnectionLease) {
    const bound = structuredClone(lease);
    return this.bridge.store.transact(tenantId, tx => {
      this.guard(tx, () => this.connectionInTransaction(tx, tenantId, workspaceId, connectionId, bound));
      const { corpId, botId, credentialRef, credentialVersion } = this.currentConnection(tx, tenantId, workspaceId, connectionId);
      return { tenantId, workspaceId, connectionId, corpId, botId, credentialRef, credentialVersion };
    });
  }
  async assertLease(tenantId: string, workspaceId: string, connectionId: string, lease: WecomConnectionLease): Promise<void> {
    await this.bridge.store.transact(tenantId, tx => {
      this.guard(tx, () => this.connectionInTransaction(tx, tenantId, workspaceId, connectionId, lease));
    });
  }
  adminConnection(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string, id: string): WecomConnectionView {
    this.administrator(tx, actor, workspaceId);
    return view(this.currentConnection(tx, actor.tenantId, workspaceId, id));
  }
}
