// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import type { WorkerJobHandler } from '@mn/worker';
import type { Job } from '@mn/contracts';
import { EnterpriseError, type EnterpriseActor } from '@mn/enterprise-services';
import { appendKernelEvent, sha256, type KernelJobLeaseAssertion, type KernelTransaction } from '@mn/kernel';
import type { EnterpriseGoalRecord } from './enterprise-goals.js';
import type { EvaluationAttempt } from './enterprise-evaluation.js';
import { OPERATING, type EnterpriseOperatingService, type OperatingPolicy, type OperatingSource, type OperatingTrigger, type OperatingBatch } from './enterprise-operating.js';
import { parseWecomTextRequest } from './enterprise-wecom-protocol.js';
import type { EnterpriseWecomRegistry, WecomConnectionLease, WecomConnectionView, WecomResolvedMember } from './enterprise-wecom-registry.js';

export const WECOM_INGRESS_JOB_KIND = 'enterprise.wecom.ingress';
export const WECOM_INGRESS = { message: 'wecom.message', state: 'wecom.connection_state', observation: 'wecom.observation' } as const;
const system = 'enterprise-system:wecom';
interface RecordBase { id: string; tenantId: string; workspaceId: string; streamVersion: number; }
interface Message extends RecordBase {
  connectionId: string; lease: WecomConnectionLease; member: WecomResolvedMember; policyDigest?: string;
  chatId: string; chatType: 'single' | 'group'; userId: string; sourceEventId: string; sourceOccurredAt: string | null; receivedAt: string; message: string;
  digest: string; status: 'needs_scope' | 'queued' | 'admitted' | 'needs_review';
}
interface Observation { id: string; state: 'connected' | 'disconnected'; reasonCode?: string; }
interface State extends RecordBase {
  status: 'connected' | 'disconnected'; observedAt: string; lease: WecomConnectionLease;
  gaps: { from: string; until: string | null; completeness: 'unknown' }[];
}
const jobId = (id: string) => 'wecom-ingress:' + id;
function record(tx: KernelTransaction, namespace: string, value: RecordBase, type: string) {
  tx.putProjection(namespace, value.id, value);
  appendKernelEvent(tx, { tenantId: value.tenantId, aggregateType: namespace, aggregateId: value.id, expectedStreamVersion: value.streamVersion - 1,
    type, actorId: system, generation: 0, correlationId: value.id, publicPayload: { workspaceId: value.workspaceId } });
}

export class EnterpriseWecomIngress {
  readonly registry: EnterpriseWecomRegistry;
  private readonly operating: EnterpriseOperatingService;
  constructor(input: { registry: EnterpriseWecomRegistry; operating: EnterpriseOperatingService }) {
    this.registry = input.registry;
    this.operating = input.operating;
    if (this.registry.bridge !== this.operating.bridge) throw new EnterpriseError('WECOM_TRANSACTION_SCOPE_MISMATCH', 503);
  }

  source(connection: WecomConnectionView): OperatingSource { return EnterpriseWecomIngress.source(connection); }
  static source(connection: WecomConnectionView): OperatingSource {
    const { tenantId, workspaceId, corpId, botId } = connection;
    return { tenantId, workspaceId, kind: 'wecom', id: 'wecom:' + sha256([tenantId, workspaceId, corpId, botId]) };
  }

  private scope(tx: KernelTransaction, source: OperatingSource, actor: EnterpriseActor): OperatingPolicy | undefined {
    const binding = tx.getProjection<OperatingSource>(OPERATING.source, source.id);
    if (!binding || binding.kind !== 'wecom' || binding.workspaceId !== source.workspaceId || binding.tenantId !== source.tenantId) return;
    const candidates = tx.listProjections<OperatingPolicy>(OPERATING.policy).filter(rule =>
      rule.tenantId === source.tenantId && rule.workspaceId === source.workspaceId && rule.status === 'active'
      && rule.responsiblePrincipalId === actor.principalId && rule.acceptedEpoch === actor.sessionEpoch
      && rule.sourceIds.includes(source.id) && rule.eventTypes.includes('wecom.request'));
    if (candidates.length !== 1) return;
    const policy = candidates[0]!;
    try { this.operating.currentPolicy(tx, policy); return policy; }
    catch (error) { if (!(error instanceof EnterpriseError) || error.status >= 500) throw error; }
  }

  /** Derive the recipient exclusively from the protected, admitted source. */
  noticeDestination(tx: KernelTransaction, goal: EnterpriseGoalRecord, messageId: string, current?: WecomConnectionLease) {
    const message = tx.getProjection<Message>(WECOM_INGRESS.message, messageId);
    if (!message || message.status !== 'admitted' || message.tenantId !== goal.tenantId || message.workspaceId !== goal.workspaceId
      || message.member.actor.principalId !== goal.owner.principalId || message.member.actor.sessionEpoch !== goal.owner.sessionEpoch
      || !message.chatId || !['single', 'group'].includes(message.chatType)
      || (message.chatType === 'single' && message.chatId !== message.userId)) throw new EnterpriseError('NOTICE_SOURCE_UNAVAILABLE', 403);
    const { tenantId, workspaceId, connectionId, userId, lease } = message;
    if (current && (current.configurationVersion !== lease.configurationVersion || current.credentialVersion !== lease.credentialVersion))
      throw new EnterpriseError('NOTICE_CONNECTION_CHANGED', 409);
    const connection = this.registry.connectionInTransaction(tx, tenantId, workspaceId, connectionId, current ?? lease);
    const member = this.registry.memberInTransaction(tx, tenantId, workspaceId, connectionId, connection.corpId, userId);
    const source = this.source(connection), policy = this.scope(tx, source, member.actor);
    if (!policy || policy.notification !== 'source' || sha256(policy) !== message.policyDigest
        || sha256(member) !== sha256(message.member) || goal.policyOrigin?.id !== policy.id
        || goal.policyOrigin.version !== policy.streamVersion || !goal.initialEvaluation)
      throw new EnterpriseError('NOTICE_PERMISSION_CHANGED', 403);
    const evaluation = tx.getProjection<EvaluationAttempt>('operating.evaluation', goal.initialEvaluation.id);
    const batch = evaluation && tx.getProjection<OperatingBatch>(OPERATING.batch, evaluation.batchId);
    if (!batch || !evaluation || evaluation.goalId !== goal.id || evaluation.status !== 'completed'
        || evaluation.tenantId !== tenantId || evaluation.workspaceId !== workspaceId
        || batch.tenantId !== tenantId || batch.workspaceId !== workspaceId || batch.policyId !== policy.id
        || batch.policyVersion !== policy.streamVersion || batch.owner.principalId !== goal.owner.principalId
        || !batch.triggerIds.some(id => {
          const trigger = tx.getProjection<OperatingTrigger>(OPERATING.trigger, id);
          return trigger?.tenantId === tenantId && trigger.workspaceId === workspaceId && trigger.status === 'received'
            && trigger.sourceId === source.id && trigger.sourceEventId === message.sourceEventId && trigger.eventType === 'wecom.request';
        })) throw new EnterpriseError('NOTICE_SOURCE_UNAVAILABLE', 403);
    return { chatId: message.chatId, chatType: message.chatType, connectionId, credentialVersion: connection.credentialVersion,
      messageDigest: message.digest, mappingId: member.mappingId, mappingVersion: member.mappingVersion };
  }

  async receive(tenantId: string, workspaceId: string, connectionId: string, lease: WecomConnectionLease, raw: string) {
    const original = structuredClone(lease);
    return this.registry.bridge.store.transact(tenantId, tx => {
      const verify = () => this.registry.connectionInTransaction(tx, tenantId, workspaceId, connectionId, original);
      const connection = verify(), source = this.source(connection);
      const { requestId: _transportId, ...input } = parseWecomTextRequest(raw, connection);
      const messageId = sha256([tenantId, input.corpId, input.botId, input.sourceEventId]), digest = sha256(input);
      const resolve = () => this.registry.memberInTransaction(tx, tenantId, workspaceId, connectionId, input.corpId, input.userId);
      const blocked = tx.getProjection<RecordBase>('wecom.quarantine', messageId);
      if (blocked) return { messageId, status: 'quarantined' as const, duplicate: true };
      let member: WecomResolvedMember;
      try { member = resolve(); }
      catch (error) {
        if (!(error instanceof EnterpriseError) || error.code !== 'WECOM_MEMBER_MAPPING_UNAVAILABLE') throw error;
        if (tx.getProjection<Message>(WECOM_INGRESS.message, messageId)) throw new EnterpriseError('WECOM_MESSAGE_CONFLICT', 409);
        tx.beforeCommit!(() => { verify(); });
        record(tx, 'wecom.quarantine', { id: messageId, tenantId, workspaceId, streamVersion: 1 }, 'wecom.unmapped_message_quarantined');
        return { messageId, status: 'quarantined' as const, duplicate: false };
      }
      tx.beforeCommit!(() => {
        verify();
        if (sha256(resolve()) !== sha256(member)) throw new EnterpriseError('WECOM_MEMBER_MAPPING_UNAVAILABLE', 403);
      });
      const previous = tx.getProjection<Message>(WECOM_INGRESS.message, messageId);
      if (previous) {
        if (previous.digest !== digest || previous.workspaceId !== workspaceId || previous.connectionId !== connectionId)
          throw new EnterpriseError('WECOM_MESSAGE_CONFLICT', 409);
        return { messageId, status: previous.status, duplicate: true };
      }
      const policy = this.scope(tx, source, member.actor), now = this.operating.now();
      const message: Message = { ...input, id: messageId, streamVersion: 1, tenantId, workspaceId, connectionId,
        lease: original, member, digest, receivedAt: now, sourceOccurredAt: input.sourceOccurredAt ?? null,
        status: policy ? 'queued' : 'needs_scope', ...(policy ? { policyDigest: sha256(policy) } : {}) };
      record(tx, WECOM_INGRESS.message, message, 'wecom.message_received');
      if (policy) {
        const id = jobId(messageId);
        const job = { id, tenantId, workspaceId, kind: WECOM_INGRESS_JOB_KIND, streamVersion: 1, status: 'available',
          payload: { messageId }, attempts: 0, availableAt: now, fencingToken: 0, idempotencyKey: id, createdAt: now, updatedAt: now } satisfies Job;
        tx.putJob(job);
        record(tx, 'job', job, 'job.created');
      }
      return { messageId, status: message.status, duplicate: false };
    });
  }

  private authorization(tx: KernelTransaction, message: Message) {
    const { tenantId, workspaceId, connectionId, lease, userId } = message;
    const current = tx.getProjection<Job>('job', lease.jobId);
    if (!current || current.status !== 'leased' || current.leaseOwner !== lease.workerId || current.fencingToken !== lease.fencingToken
      || !current.leaseExpiresAt || Date.parse(current.leaseExpiresAt) <= Date.parse(this.operating.now())) return;
    try {
      const connection = this.registry.connectionInTransaction(tx, tenantId, workspaceId, connectionId, lease);
      const member = this.registry.memberInTransaction(tx, tenantId, workspaceId, connectionId, connection.corpId, userId);
      if (sha256(member) !== sha256(message.member)) return;
      const source = this.source(connection), policy = this.scope(tx, source, member.actor);
      if (policy && sha256(policy) === message.policyDigest) return { policy, source };
    } catch (error) {
      if (!(error instanceof EnterpriseError) || !['WECOM_MEMBER_MAPPING_UNAVAILABLE', 'WECOM_CONNECTION_LEASE_STALE'].includes(error.code)) throw error;
    }
  }

  async process(tenantId: string, messageId: string, input: KernelJobLeaseAssertion, signal?: AbortSignal) {
    const { workerId, fencingToken, jobId: id } = input;
    return this.registry.bridge.store.transact(tenantId, tx => {
      const job = tx.getProjection<Job>('job', id), message = tx.getProjection<Message>(WECOM_INGRESS.message, messageId);
      if (!message || message.tenantId !== tenantId || message.status !== 'queued' || id !== jobId(messageId)
        || job?.tenantId !== tenantId || job.kind !== WECOM_INGRESS_JOB_KIND || job.workspaceId !== message.workspaceId
        || job.payload.messageId !== messageId || !job.leaseExpiresAt) throw new EnterpriseError('WECOM_INGRESS_JOB_INVALID', 409);
      if (!tx.assertJobLease || !tx.settleJob) throw new EnterpriseError('WECOM_JOB_LEASE_UNAVAILABLE', 503);
      const lease = { workerId, fencingToken, jobId: id, occurredAt: this.operating.now() };
      tx.assertJobLease(lease);
      const grant = this.authorization(tx, message);
      const status = grant ? 'admitted' : 'needs_review';
      if (grant) this.operating.admitWecomRequest(tx, grant.source, grant.policy, { sourceEventId: message.sourceEventId,
        senderPrincipalId: message.member.actor.principalId, message: message.message, messageId });
      const updated: Message = { ...message, streamVersion: message.streamVersion + 1, status };
      record(tx, WECOM_INGRESS.message, updated, 'wecom.message_processed');
      const deadline = Date.parse(job.leaseExpiresAt);
      tx.beforeCommit!(() => {
        if (signal?.aborted || !Number.isFinite(deadline) || Date.parse(this.operating.now()) >= deadline || (grant && !this.authorization(tx, message)))
          throw new EnterpriseError('WECOM_INGRESS_LEASE_STALE', 409);
      });
      const settlement = tx.settleJob({ ...lease, outcome: 'completed', value: { messageId, status } });
      return { status, settlement };
    });
  }

  workerHandler(): WorkerJobHandler {
    return async (job, context) => {
      const messageId = job.payload.messageId;
      if (job.kind !== WECOM_INGRESS_JOB_KIND || typeof messageId !== 'string' || context.signal.aborted)
        throw new EnterpriseError('WECOM_INGRESS_JOB_INVALID', 409);
      const result = await this.process(job.tenantId, messageId, { jobId: job.id, workerId: context.workerId,
        fencingToken: context.fencingToken, occurredAt: this.operating.now() }, context.signal);
      context.acknowledgeJobSettlement?.(result.settlement);
      return { messageId, status: result.status };
    };
  }

  /** Only the trusted connector supplies an already authenticated, open socket for the claimed bot. */
  async consumeAuthenticatedSocket(tenantId: string, workspaceId: string, connectionId: string, lease: WecomConnectionLease,
    socket: EventTarget & { readonly readyState: number; close(): void }, signal: AbortSignal): Promise<void> {
    const bound = structuredClone(lease), session = randomUUID();
    if (signal.aborted || socket.readyState !== 1) {
      socket.close();
      throw new EnterpriseError('WECOM_CONNECTION_UNAVAILABLE', 409);
    }
    let closed = false, failure: EnterpriseError | undefined;
    const frames: string[] = [];
    let wake: (() => void) | undefined;
    const stop = () => { closed = true; wake?.(); };
    const onMessage = (event: Event) => {
      if (closed) return;
      if (!('data' in event) || typeof event.data !== 'string' || Buffer.byteLength(event.data, 'utf8') > 65536 || frames.length >= 16) {
        failure = new EnterpriseError('WECOM_INPUT_LIMIT', 409);
        stop();
        return;
      }
      frames.push(event.data);
      wake?.();
    };
    socket.addEventListener('message', onMessage);
    socket.addEventListener('error', stop);
    socket.addEventListener('close', stop);
    signal.addEventListener('abort', stop, { once: true });
    const observation = (state: 'connected' | 'disconnected') =>
      this.connectionEvent(tenantId, workspaceId, connectionId, bound, { id: session + '-' + state, state });
    let connected = false;
    try {
      await observation('connected');
      connected = true;
      while (!signal.aborted && (frames.length || !closed)) {
        const frame = frames.shift();
        if (frame !== undefined) {
          await this.receive(tenantId, workspaceId, connectionId, bound, frame);
          continue;
        }
        // Wake periodically even when a replaced connection receives no further messages.
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5000);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
        if (!closed && !frames.length) await this.registry.assertLease(tenantId, workspaceId, connectionId, bound);
      }
      if (failure) throw failure;
    } finally {
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('error', stop);
      socket.removeEventListener('close', stop);
      signal.removeEventListener('abort', stop);
      socket.close();
      if (connected) await observation('disconnected');
    }
  }

  async connectionEvent(tenantId: string, workspaceId: string, connectionId: string, lease: WecomConnectionLease, event: Observation) {
    const original = structuredClone(lease), input = structuredClone(event);
    if (!input.id?.trim() || input.id.length > 200 || !['connected', 'disconnected'].includes(input.state))
      throw new EnterpriseError('WECOM_OBSERVATION_INVALID', 400);
    return this.registry.bridge.store.transact(tenantId, tx => {
      const verify = () => this.registry.connectionInTransaction(tx, tenantId, workspaceId, connectionId, original);
      const source = this.source(verify());
      tx.beforeCommit!(() => { verify(); });
      const id = sha256([source.id, input.id]), digest = sha256(input);
      const prior = tx.getProjection<{ digest: string }>(WECOM_INGRESS.observation, id);
      if (prior) {
        if (prior.digest !== digest) throw new EnterpriseError('WECOM_OBSERVATION_CONFLICT', 409);
        return;
      }
      const observation = { tenantId, workspaceId, streamVersion: 1, id, digest };
      record(tx, WECOM_INGRESS.observation, observation, 'wecom.connection_observed');
      const earlier = tx.getProjection<State>(WECOM_INGRESS.state, source.id), gaps = structuredClone(earlier?.gaps ?? []);
      const observedAt = this.operating.now();
      if (input.state === 'connected' && earlier?.status === 'connected' && sha256(earlier.lease) !== sha256(original)) {
        // A hard stop cannot write a disconnect event. The last observation is the conservative lower bound.
        gaps.push({ from: earlier.observedAt, until: observedAt, completeness: 'unknown' });
      }
      if (input.state === 'disconnected' && earlier?.status !== 'disconnected') gaps.push({ from: observedAt, until: null, completeness: 'unknown' });
      if (input.state === 'connected' && gaps.at(-1)?.until === null) gaps.at(-1)!.until = observedAt;
      const state: State = { id: source.id, tenantId, workspaceId, streamVersion: (earlier?.streamVersion ?? 0) + 1, status: input.state, observedAt, gaps, lease: original };
      record(tx, WECOM_INGRESS.state, state, 'wecom.connection_state_updated');
    });
  }

  async connectionState(actor: EnterpriseActor, workspaceId: string, id: string) {
    return this.registry.bridge.store.transact(actor.tenantId, tx => {
      const verify = () => this.registry.adminConnection(tx, actor, workspaceId, id);
      const connection = verify(), source = this.source(connection);
      tx.beforeCommit!(() => { verify(); });
      const state = tx.getProjection<State>(WECOM_INGRESS.state, source.id);
      if (!state) return { status: 'unknown', gaps: [] as State['gaps'] };
      const job = tx.getProjection<Job>('job', state.lease.jobId);
      const valid = connection.enabled && state.lease.configurationVersion === connection.streamVersion
        && state.lease.credentialVersion === connection.credentialVersion && job?.status === 'leased'
        && job.fencingToken === state.lease.fencingToken && job.leaseOwner === state.lease.workerId
        && !!job.leaseExpiresAt && Date.parse(job.leaseExpiresAt) > Date.parse(this.operating.now());
      return { status: valid ? state.status : 'unknown', gaps: state.gaps, observedAt: state.observedAt };
    });
  }
}
