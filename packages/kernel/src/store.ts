import type {
  EventAppendRequest,
  EventPage,
  JsonObject,
  JsonValue,
  KernelEventV1,
  Job,
  Execution,
  ExclusiveResourceClaimInput,
  ExclusiveResourceClaimReceipt,
  ExclusiveResourceOwnership,
} from "@mn/contracts";
import { computeEventDigest, computeEventHmac, guardedTransaction, assertExclusiveResourceIndex, exclusiveResourceEvent, exclusiveResourceKey,
  replayExclusiveResourceClaims, validateExclusiveResourceClaim, ExclusiveResourceError, EXCLUSIVE_RESOURCE_EVENT, EXCLUSIVE_RESOURCE_AGGREGATE } from "@mn/contracts";
import { StreamVersionConflictError } from "./errors.js";
import { appendKernelEvent } from './projections.js';

export interface IdempotencyRecord {
  readonly tenantId: string;
  readonly scope: string;
  readonly key: string;
  readonly requestDigest: string;
  readonly response: unknown;
  readonly createdAt: string;
}

export interface KernelJobWrite {
  readonly id: string;
  readonly tenantId: string;
  readonly workspaceId?: string;
  readonly kind: string;
  readonly payload: JsonObject;
  readonly availableAt: string;
  readonly idempotencyKey: string;
}

export interface KernelOutboxWrite {
  readonly id: string;
  readonly tenantId: string;
  readonly topic: string;
  readonly payload: JsonObject;
  readonly availableAt?: string;
}

export interface KernelJobLeaseAssertion {
  readonly jobId: string;
  readonly workerId: string;
  readonly fencingToken: number;
  readonly occurredAt: string;
}

export interface KernelJobSettlement {
  readonly jobId: string;
  readonly workerId: string;
  readonly fencingToken: number;
  readonly outcome: "completed" | "failed";
  readonly value: JsonValue;
  readonly occurredAt: string;
}

export interface KernelJobSettlementReceipt extends KernelJobSettlement {
  readonly settled: true;
}

export interface KernelJobInvalidation {
  readonly jobId: string;
  readonly reason: JsonObject;
  readonly occurredAt: string;
}

export interface KernelJobInvalidationReceipt extends KernelJobInvalidation {
  readonly invalidated: true;
  readonly previousStatus: "available" | "leased";
  readonly fencingToken: number;
}

export interface KernelTransaction {
  readonly protectedFactStorage?: boolean;
  getStreamVersion?(aggregateType: string, aggregateId: string): number;
  beforeCommit?(check: () => void): void;
  /** Globally claims an immutable resource and records its authenticated fact in this same transaction. */
  claimExclusiveResource?(input: ExclusiveResourceClaimInput): ExclusiveResourceClaimReceipt;
  appendEvent(request: EventAppendRequest): KernelEventV1;
  getProjection<T>(namespace: string, id: string): T | undefined;
  listProjections<T>(namespace: string): readonly T[];
  putProjection<T>(namespace: string, id: string, value: T): void;
  deleteProjection(namespace: string, id: string): void;
  getIdempotency(scope: string, key: string): IdempotencyRecord | undefined;
  putIdempotency(record: IdempotencyRecord): void;
  putJob(job: KernelJobWrite): void;
  putOutbox(message: KernelOutboxWrite): void;
  /**
   * Storage-backed implementations validate the physical lease and its query
   * projection inside this same transaction. Worker business writes must fail
   * closed when the capability is unavailable.
   */
  assertJobLease?(input: KernelJobLeaseAssertion): void;
  /**
   * Storage-backed implementations settle the physical Job and its lifecycle
   * projections in the same transaction as product writes.
   */
  settleJob?(input: KernelJobSettlement): KernelJobSettlementReceipt;
  /**
   * Atomically makes an available or leased Job unclaimable. Invalidating a
   * lease advances its fencing token, so an in-flight Worker can no longer
   * commit a result after the user terminates the operation.
   */
  invalidateJob?(input: KernelJobInvalidation): KernelJobInvalidationReceipt;
}

export interface KernelStore {
  transact<T>(tenantId: string, work: (transaction: KernelTransaction) => T): Promise<T>;
  readEvents(tenantId: string, afterPosition: number, limit: number): Promise<EventPage>;
  /** Internal authenticated history for rebuilding projections, independent of SSE cursor retention. */
  readEventHistory?(tenantId: string, afterPosition: number, limit: number): Promise<EventPage>;
  /** 企业 Host 用于启动时逐租户恢复并校验插件 lock。 */
  listTenantIds?(): Promise<readonly string[]>;
}

interface MemoryState {
  events: KernelEventV1[];
  projections: Map<string, unknown>;
  idempotency: Map<string, IdempotencyRecord>;
  positions: Map<string, number>;
  streamVersions: Map<string, number>;
  jobs: Map<string, KernelJobWrite>;
  outbox: Map<string, KernelOutboxWrite>;
  exclusiveResources: Map<string, ExclusiveResourceOwnership>;
}

function cloneState(state: MemoryState): MemoryState {
  return {
    events: [...state.events],
    projections: new Map(state.projections),
    idempotency: new Map(state.idempotency),
    positions: new Map(state.positions),
    streamVersions: new Map(state.streamVersions),
    jobs: new Map(state.jobs),
    outbox: new Map(state.outbox),
    exclusiveResources: new Map(state.exclusiveResources),
  };
}

export class InMemoryKernelStore implements KernelStore {
  private state: MemoryState = {
    events: [],
    projections: new Map(),
    idempotency: new Map(),
    positions: new Map(),
    streamVersions: new Map(),
    jobs: new Map(),
    outbox: new Map(),
    exclusiveResources: new Map(),
  };

  constructor(
    private readonly hmacKey: Uint8Array = Buffer.from("development-only-kernel-hmac-key"),
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  async transact<T>(tenantId: string, work: (transaction: KernelTransaction) => T): Promise<T> {
    const staged = cloneState(this.state);
    let ordinal = 0;
    const append = (request: EventAppendRequest, ownership = false): KernelEventV1 => {
        if (!ownership && (request.type === EXCLUSIVE_RESOURCE_EVENT || request.aggregateType === EXCLUSIVE_RESOURCE_AGGREGATE)) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_INVALID');
        if (request.tenantId !== tenantId) throw new Error("事务不能跨租户写入");
        const streamKey = `${tenantId}:${request.aggregateType}:${request.aggregateId}`;
        const actual = staged.streamVersions.get(streamKey) ?? 0;
        if (actual !== request.expectedStreamVersion) {
          throw new StreamVersionConflictError(request.expectedStreamVersion, actual);
        }
        const position = (staged.positions.get(tenantId) ?? 0) + 1;
        const previous = [...staged.events]
          .reverse()
          .find((event) => event.tenantId === tenantId);
        const body = {
          schemaVersion: 1 as const,
          id: `event-${tenantId}-${position}-${++ordinal}`,
          tenantId,
          position,
          aggregateType: request.aggregateType,
          aggregateId: request.aggregateId,
          streamVersion: actual + 1,
          type: request.type,
          occurredAt: this.now(),
          actorId: request.actorId,
          executionId: request.executionId,
          generation: request.generation,
          causationId: request.causationId,
          correlationId: request.correlationId,
          publicPayload: request.publicPayload,
          protectedPayloadRef: request.protectedPayloadRef,
          previousDigest: previous?.digest,
        };
        const digest = computeEventDigest(body);
        const event: KernelEventV1 = { ...body, digest, hmac: computeEventHmac(digest, this.hmacKey) };
        staged.events.push(event);
        staged.positions.set(tenantId, position);
        staged.streamVersions.set(streamKey, actual + 1);
        return event;
    };
    const transaction: KernelTransaction = {
      getStreamVersion: (type,id) => staged.streamVersions.get(`${tenantId}:${type}:${id}`) ?? 0,
      appendEvent: request => append(request),
      claimExclusiveResource: raw => {
        const input = validateExclusiveResourceClaim(raw), claims = replayExclusiveResourceClaims(staged.events, this.hmacKey);
        assertExclusiveResourceIndex([...staged.exclusiveResources.values()], claims);
        const key = exclusiveResourceKey(input.namespace, input.resourceKey), previous = claims.get(key);
        if (previous) {
          if (previous.tenantId !== tenantId || previous.ownerAggregateType !== input.ownerAggregateType || previous.ownerAggregateId !== input.ownerAggregateId) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_CONFLICT');
          return { claimed: true };
        }
        const event = append(exclusiveResourceEvent(tenantId, input), true);
        staged.exclusiveResources.set(key, { namespace: input.namespace, resourceKey: input.resourceKey, tenantId,
          ownerAggregateType: input.ownerAggregateType, ownerAggregateId: input.ownerAggregateId, claimEventId: event.id });
        return { claimed: true };
      },
      getProjection: <T>(namespace: string, id: string) =>
        staged.projections.get(`${tenantId}:${namespace}:${id}`) as T | undefined,
      listProjections: <T>(namespace: string) => {
        const prefix = `${tenantId}:${namespace}:`;
        return [...staged.projections.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([, value]) => value as T);
      },
      putProjection: <T>(namespace: string, id: string, value: T) => {
        staged.projections.set(`${tenantId}:${namespace}:${id}`, value);
      },
      deleteProjection: (namespace: string, id: string) => {
        staged.projections.delete(`${tenantId}:${namespace}:${id}`);
      },
      getIdempotency: (scope: string, key: string) =>
        staged.idempotency.get(`${tenantId}:${scope}:${key}`),
      putIdempotency: (record: IdempotencyRecord) => {
        staged.idempotency.set(`${tenantId}:${record.scope}:${record.key}`, record);
      },
      putJob: (job) => {
        if (job.tenantId !== tenantId) throw new Error("事务不能跨租户写入 Job");
        const key = `${tenantId}:${job.id}`;
        if (staged.jobs.has(key)) throw new Error(`Job ${job.id} 已存在`);
        staged.jobs.set(key, job);
      },
      putOutbox: (message) => {
        if (message.tenantId !== tenantId) throw new Error("事务不能跨租户写入 outbox");
        const key = `${tenantId}:${message.id}`;
        if (staged.outbox.has(key)) throw new Error(`Outbox ${message.id} 已存在`);
        staged.outbox.set(key, message);
      },
      assertJobLease: (input) => {
        const value = staged.projections.get(`${tenantId}:job:${input.jobId}`);
        const job = typeof value === "object" && value !== null
          ? value as Record<string, unknown>
          : undefined;
        if (!job
          || job.status !== "leased"
          || job.leaseOwner !== input.workerId
          || job.fencingToken !== input.fencingToken
          || typeof job.leaseExpiresAt !== "string"
          || Date.parse(job.leaseExpiresAt) <= Date.parse(input.occurredAt)) {
          const error = new Error(`Worker no longer owns job ${input.jobId}`) as Error & { code: string };
          error.code = "STALE_FENCING_TOKEN";
          throw error;
        }
      },
      settleJob: (input) => {
        transaction.assertJobLease!(input);
        const job = transaction.getProjection<Job>('job', input.jobId)!;
        const { leaseOwner: _owner, leaseExpiresAt: _expiry, ...withoutLease } = job;
        const next = { ...withoutLease, status: input.outcome, streamVersion: job.streamVersion + 1, updatedAt: input.occurredAt };
        transaction.putProjection('job', job.id, next);
        appendKernelEvent(transaction, { tenantId, aggregateType: 'job', aggregateId: job.id, expectedStreamVersion: job.streamVersion,
          type: `job.${input.outcome}`, actorId: `worker:${input.workerId}`, generation: 1, correlationId: `job:${job.id}:${input.fencingToken}`, publicPayload: { status: input.outcome } });
        if (job.kind === 'agent.execution.run' && typeof job.payload.executionId === 'string') {
          const execution = transaction.getProjection<Execution>('execution', job.payload.executionId);
          if (!execution) throw new Error('Execution 不存在');
          if (!['completed', 'failed', 'cancelled', 'needs_reconciliation', 'interrupted'].includes(execution.status)) {
            const status = input.outcome === 'completed' && input.value && typeof input.value === 'object' && !Array.isArray(input.value) && (input.value as JsonObject).status === 'paused' ? 'paused' : input.outcome;
            transaction.putProjection('execution', execution.id, { ...execution, status, streamVersion: execution.streamVersion + 1, updatedAt: input.occurredAt });
            appendKernelEvent(transaction, { tenantId, aggregateType: 'execution', aggregateId: execution.id, expectedStreamVersion: execution.streamVersion,
              type: `execution.${status}`, actorId: `worker:${input.workerId}`, executionId: execution.id, generation: execution.generation,
              correlationId: `job:${job.id}:${input.fencingToken}`, publicPayload: { status } });
          }
        }
        return { ...input, settled: true };
      },
      invalidateJob: (input) => {
        const key = `${tenantId}:${input.jobId}`;
        const physical = staged.jobs.get(key);
        const value = staged.projections.get(`${tenantId}:job:${input.jobId}`);
        const projected = typeof value === "object" && value !== null
          ? value as Record<string, unknown>
          : undefined;
        if (!physical
          || !projected
          || (projected.status !== "available" && projected.status !== "leased")
          || !Number.isSafeInteger(projected.fencingToken)) {
          throw new Error(`Job ${input.jobId} 不是可失效的待执行 Job`);
        }
        staged.jobs.delete(key);
        return {
          ...input,
          invalidated: true as const,
          previousStatus: projected.status,
          fencingToken: Number(projected.fencingToken) + 1,
        };
      },
    };
    const guarded = guardedTransaction(transaction);
    try {
      const result = work(guarded.transaction);
      if (result && typeof (result as {then?: unknown}).then === 'function') { if(result instanceof Promise)void result.catch(()=>{});throw new TypeError('Transaction callbacks must be synchronous'); }
      guarded.validate(); this.state = staged; return result;
    } finally { guarded.close(); }
  }

  async readEvents(tenantId: string, afterPosition: number, limit: number): Promise<EventPage> {
    const floor = 0;
    const events = this.state.events
      .filter((event) => event.tenantId === tenantId && event.position > afterPosition)
      .slice(0, limit);
    return {
      events,
      nextPosition: events.at(-1)?.position ?? afterPosition,
      retentionFloor: floor,
    };
  }

  async readEventHistory(tenantId: string, afterPosition: number, limit: number): Promise<EventPage> {
    return this.readEvents(tenantId, afterPosition, limit);
  }

  async rebuildExclusiveResourceClaims(): Promise<{ readonly count: number }> {
    const claims = replayExclusiveResourceClaims(this.state.events, this.hmacKey);
    this.state.exclusiveResources = new Map(claims);
    return { count: claims.size };
  }

  async listTenantIds(): Promise<readonly string[]> {
    return [...new Set(this.state.events.map((event) => event.tenantId))].sort();
  }

  readJobs(tenantId: string): readonly KernelJobWrite[] {
    return [...this.state.jobs.entries()]
      .filter(([key]) => key.startsWith(`${tenantId}:`))
      .map(([, job]) => job);
  }

  readOutbox(tenantId: string): readonly KernelOutboxWrite[] {
    return [...this.state.outbox.entries()]
      .filter(([key]) => key.startsWith(`${tenantId}:`))
      .map(([, message]) => message);
  }
}
