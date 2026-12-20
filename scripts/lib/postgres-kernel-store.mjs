// SPDX-License-Identifier: Apache-2.0

import { scopePostgresPool } from "@mn/storage";
import { randomUUID } from "node:crypto";
import { EXCLUSIVE_RESOURCE_AGGREGATE, EXCLUSIVE_RESOURCE_EVENT, ExclusiveResourceError,
  exclusiveResourceEvent, exclusiveResourceKey, replayExclusiveResourceClaims, validateExclusiveResourceClaim } from "@mn/contracts";
import { createProjectionFacts, CORE_PROJECTION_NAMESPACES, replayCoreProjections, guardedTransaction, PROTECTED_CORE_PROJECTION_NAMESPACES } from "@mn/contracts";

import { assertProtectedIdempotencyState, assertIdempotencyReplayCoverage, assertProtectedCoreProjectionState, prepareCoreProjectionProtectionUpgrade, computeEventDigest, computeEventHmac, POSTGRES_SCHEMA_SQL, captureProjectionJournal, prepareJournalRebuild, isJournalNamespace, assertEventPageIntegrity } from "@mn/storage";

const ENTERPRISE_SCHEMA_SQL = `
${POSTGRES_SCHEMA_SQL}

-- The claim event itself is authoritative. No second ownership table is maintained.
create unique index if not exists resource_ownership_global on mn_v2.events (aggregate_id)
  where aggregate_type = 'resource.ownership';
create unique index if not exists resource_ownership_stream on mn_v2.stream_heads (aggregate_id)
  where aggregate_type = 'resource.ownership';

create table if not exists mn_v2.runtime_locks (
  singleton boolean primary key default true check (singleton),
  engine_digest text not null,
  plugin_digest text not null,
  updated_at timestamptz not null
);

create table if not exists mn_v2.reconciliations (
  execution_id text primary key,
  job_id text not null,
  fencing_token bigint not null,
  status text not null check (status in ('needs_reconciliation', 'terminated', 'completed', 'replaced')),
  occurred_at timestamptz not null,
  resolved_at timestamptz
);
`;

function safeInteger(value, label) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new RangeError(`${label} 超出安全整数范围`);
  return parsed;
}

function json(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

function iso(value) {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function projectionKey(namespace, id) {
  return JSON.stringify([namespace, id]);
}

function idempotencyKey(scope, key) {
  return JSON.stringify([scope, key]);
}

function idempotencyStorageKey(scope, key) {
  return `kernel:${Buffer.from(idempotencyKey(scope, key)).toString("base64url")}`;
}

function parseIdempotencyStorageKey(value) {
  if (!value.startsWith("kernel:")) throw new Error("幂等键不属于 Kernel namespace");
  return splitPair(Buffer.from(value.slice("kernel:".length), "base64url").toString("utf8"), "幂等");
}

function splitPair(value, label) {
  const pair = JSON.parse(value);
  if (!Array.isArray(pair) || pair.length !== 2 || pair.some((item) => typeof item !== "string")) {
    throw new Error(`${label} 键格式无效`);
  }
  return pair;
}

function rowToEvent(row) {
  return {
    schemaVersion: 1,
    id: String(row.event_id),
    tenantId: String(row.tenant_id),
    position: safeInteger(row.position, "事件位置"),
    aggregateType: String(row.aggregate_type),
    aggregateId: String(row.aggregate_id),
    streamVersion: safeInteger(row.stream_version, "事件流版本"),
    type: String(row.event_type),
    occurredAt: iso(row.occurred_at),
    actorId: String(row.actor_id),
    ...(row.execution_id == null ? {} : { executionId: String(row.execution_id) }),
    generation: safeInteger(row.generation, "generation"),
    ...(row.causation_id == null ? {} : { causationId: String(row.causation_id) }),
    correlationId: String(row.correlation_id),
    publicPayload: json(row.public_payload),
    ...(row.protected_payload_ref == null ? {} : { protectedPayloadRef: String(row.protected_payload_ref) }),
    ...(row.previous_digest == null ? {} : { previousDigest: String(row.previous_digest) }),
    digest: String(row.digest),
    hmac: String(row.hmac),
  };
}

export class PostgresKernelStore {
  #pool;
  #hmacKey;
  #now;
  #projectionJournal;

  constructor({ pool, hmacKey, now = () => new Date().toISOString(), projectionJournal, namespace = "mn_v2" }) {
    if (!pool?.connect || !pool?.query) throw new TypeError("PostgreSQL pool 无效");
    if (!(hmacKey instanceof Uint8Array) || hmacKey.byteLength < 32) {
      throw new TypeError("事件 HMAC 密钥至少需要 32 字节");
    }
    this.#pool = scopePostgresPool(pool, namespace);
    this.#hmacKey = Buffer.from(hmacKey);
    this.#now = now;
    this.#projectionJournal = projectionJournal;
  }

  configureProjectionJournal(options) {
    if (this.#projectionJournal) throw new Error("Projection journal is already configured");
    this.#projectionJournal = options;
  }

  async validateProjectionJournal() {
    if (!this.#projectionJournal) return;
    const rows = await this.#pool.query("select namespace, projection_key, value_json from mn_v2.projections");
    assertProtectedCoreProjectionState(this.#projectionJournal, rows.rows.map(row => ({
      namespace: row.namespace, id: row.projection_key, value: json(row.value_json),
    })));
    const receipts = await this.#pool.query("select response_json from mn_v2.idempotency");
    assertProtectedIdempotencyState(this.#projectionJournal, receipts.rows.map(row => ({ response: json(row.response_json) })));
  }

  async initialize() {
    await this.#pool.query(ENTERPRISE_SCHEMA_SQL);
  }

  async setRuntimeLocks(engineDigest, pluginDigest) {
    await this.#pool.query(`
      insert into mn_v2.runtime_locks (singleton, engine_digest, plugin_digest, updated_at)
      values (true, $1, $2, now())
      on conflict (singleton) do nothing
    `, [engineDigest, pluginDigest]);
  }

  async runtimeLocks() {
    const result = await this.#pool.query(
      "select engine_digest, plugin_digest from mn_v2.runtime_locks where singleton = true",
    );
    const row = result.rows[0];
    return row ? {
      engineLockDigest: String(row.engine_digest),
      pluginLockDigest: String(row.plugin_digest),
    } : undefined;
  }

  async listTenantIds() {
    const result = await this.#pool.query(
      "select tenant_id from mn_v2.tenant_heads union select tenant_id from mn_v2.events order by tenant_id asc",
    );
    return result.rows.map((row) => String(row.tenant_id));
  }

  async transact(tenantId, work) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#transactOnce(tenantId, work);
      } catch (error) {
        // These SQLSTATEs confirm rollback. Connection loss may hide a committed
        // result and must never replay the transaction callback automatically.
        if (attempt >= 4 || (error.code !== "40001" && error.code !== "40P01")) throw error;
        await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1) + Math.floor(Math.random() * 20)));
      }
    }
  }

  async #transactOnce(tenantId, work) {
    if (typeof tenantId !== "string" || !tenantId.trim()) throw new TypeError("tenantId 不能为空");
    const client = await this.#pool.connect();
    let guarded;
    try {
      await client.query("begin isolation level serializable");
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [tenantId]);
      await client.query(`
        insert into mn_v2.tenant_heads (tenant_id, next_position, previous_digest, retention_floor)
        values ($1, 1, null, 1) on conflict (tenant_id) do nothing
      `, [tenantId]);
      const headResult = await client.query(`
        select next_position, previous_digest from mn_v2.tenant_heads
        where tenant_id = $1 for update
      `, [tenantId]);
      const streamResult = await client.query(`
        select aggregate_type, aggregate_id, stream_version from mn_v2.stream_heads
        where tenant_id = $1
      `, [tenantId]);
      const projectionResult = await client.query(`
        select namespace, projection_key, value_json from mn_v2.projections
        where tenant_id = $1
      `, [tenantId]);
      const idempotencyResult = await client.query(`
        select idempotency_key, request_hash, response_json, created_at from mn_v2.idempotency
        where tenant_id = $1 and idempotency_key like 'kernel:%'
      `, [tenantId]);
      const pendingJobResult = await client.query(`
        select job_id, status, lease_owner, lease_expires_at, fencing_token
        from mn_v2.jobs where tenant_id = $1 and status in ('available', 'leased')
        for update
      `, [tenantId]);

      const head = headResult.rows[0];
      let nextPosition = safeInteger(head?.next_position ?? 1, "事件位置");
      let previousDigest = head?.previous_digest == null ? undefined : String(head.previous_digest);
      const streams = new Map(streamResult.rows.map((row) => [
        `${row.aggregate_type}\0${row.aggregate_id}`,
        safeInteger(row.stream_version, "事件流版本"),
      ]));
      const changedStreams = new Map();
      const projections = new Map(projectionResult.rows.map((row) => [
        projectionKey(String(row.namespace), String(row.projection_key)),
        json(row.value_json),
      ]));
      const idempotency = new Map(idempotencyResult.rows.map((row) => {
        const [scope, key] = parseIdempotencyStorageKey(String(row.idempotency_key));
        return [idempotencyKey(scope, key), {
          tenantId,
          scope,
          key,
          requestDigest: String(row.request_hash),
          response: json(row.response_json),
          createdAt: iso(row.created_at),
        }];
      }));
      const pendingJobs = new Map(pendingJobResult.rows.map((row) => [String(row.job_id), row]));
      const changedProjections = new Map();
      const deletedProjections = new Set();
      const changedIdempotency = new Map();
      const events = [];
      const jobs = [];
      const outbox = [];
      const settledJobs = [];
      const invalidatedJobs = [];
      const exclusive = new Map();
      const claimWriter = Symbol("ownership-event");

      const transaction = {
        protectedFactStorage: this.#projectionJournal?.namespaces.includes("*non-core") === true && PROTECTED_CORE_PROJECTION_NAMESPACES.every(name => this.#projectionJournal.namespaces.includes(name)),
        getStreamVersion: (type,id) => streams.get(`${type}\0${id}`) ?? 0,
        claimExclusiveResource: raw => {
          const input = validateExclusiveResourceClaim(raw);
          const key = exclusiveResourceKey(input.namespace, input.resourceKey);
          const request = exclusiveResourceEvent(tenantId, input);
          const prior = exclusive.get(key);
          if (prior && (prior.input.ownerAggregateType !== input.ownerAggregateType
              || prior.input.ownerAggregateId !== input.ownerAggregateId)) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_CONFLICT');
          if (!prior) {
            const version = transaction.getStreamVersion(request.aggregateType, request.aggregateId);
            if (version !== 0 && version !== 1) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_HISTORY_INVALID');
            exclusive.set(key, { input, version });
            if (!version) transaction.appendEvent(request, claimWriter);
          }
          return { claimed: true };
        },
        appendEvent: (request, writer) => {
          if ((request.type === EXCLUSIVE_RESOURCE_EVENT || request.aggregateType === EXCLUSIVE_RESOURCE_AGGREGATE)
              && writer !== claimWriter) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_INVALID');
          if (request.tenantId !== tenantId) throw new Error("事务不能跨租户写入");
          const streamKey = `${request.aggregateType}\0${request.aggregateId}`;
          const actual = streams.get(streamKey) ?? 0;
          if (actual !== request.expectedStreamVersion) {
            const error = new Error(`对象版本冲突：预期 ${request.expectedStreamVersion}，实际 ${actual}`);
            error.code = "STREAM_VERSION_CONFLICT";
            error.expected = request.expectedStreamVersion;
            error.actual = actual;
            throw error;
          }
          const body = {
            schemaVersion: 1,
            id: randomUUID(),
            tenantId,
            position: nextPosition++,
            aggregateType: request.aggregateType,
            aggregateId: request.aggregateId,
            streamVersion: actual + 1,
            type: request.type,
            occurredAt: this.#now(),
            actorId: request.actorId,
            ...(request.executionId ? { executionId: request.executionId } : {}),
            generation: request.generation,
            ...(request.causationId ? { causationId: request.causationId } : {}),
            correlationId: request.correlationId,
            publicPayload: request.publicPayload,
            ...(request.protectedPayloadRef ? { protectedPayloadRef: request.protectedPayloadRef } : {}),
            ...(previousDigest ? { previousDigest } : {}),
          };
          const eventDigest = computeEventDigest(body);
          const event = { ...body, digest: eventDigest, hmac: computeEventHmac(eventDigest, this.#hmacKey) };
          previousDigest = eventDigest;
          streams.set(streamKey, actual + 1);
          changedStreams.set(streamKey, actual + 1);
          events.push(event);
          return event;
        },
        getProjection: (namespace, id) => projections.get(projectionKey(namespace, id)),
        listProjections: (namespace) => {
          const values = [];
          for (const [key, value] of projections) {
            if (splitPair(key, "投影")[0] === namespace) values.push(value);
          }
          return values;
        },
        putProjection: (namespace, id, value) => {
          const key = projectionKey(namespace, id);
          projections.set(key, value);
          changedProjections.set(key, value);
          deletedProjections.delete(key);
        },
        deleteProjection: (namespace, id) => {
          const key = projectionKey(namespace, id);
          projections.delete(key);
          changedProjections.delete(key);
          deletedProjections.add(key);
        },
        getIdempotency: (scope, key) => idempotency.get(idempotencyKey(scope, key)),
        putIdempotency: (record) => {
          if (record.tenantId !== tenantId) throw new Error("事务不能跨租户写入幂等记录");
          const mapKey = idempotencyKey(record.scope, record.key);
          idempotency.set(mapKey, record);
          changedIdempotency.set(mapKey, record);
        },
        putJob: (job) => {
          if (job.tenantId !== tenantId) throw new Error("事务不能跨租户写入 Job");
          if (!job.id?.trim() || !job.kind?.trim() || !job.idempotencyKey?.trim()) {
            throw new Error("Job 的 id、kind 和 idempotencyKey 不能为空");
          }
          jobs.push(job);
        },
        putOutbox: (message) => {
          if (message.tenantId !== tenantId) throw new Error("事务不能跨租户写入 outbox");
          if (!message.id?.trim() || !message.topic?.trim()) {
            throw new Error("outbox 的 id 和 topic 不能为空");
          }
          outbox.push(message);
        },
        assertJobLease: ({ jobId, workerId, fencingToken, occurredAt }) => {
          const row = pendingJobs.get(jobId);
          const projected = projections.get(projectionKey("job", jobId));
          if (!row
            || row.status !== "leased"
            || row.lease_owner !== workerId
            || safeInteger(row.fencing_token, "fencing token") !== fencingToken
            || row.lease_expires_at == null
            || Date.parse(iso(row.lease_expires_at)) <= Date.parse(occurredAt)
            || projected?.status !== "leased"
            || projected?.leaseOwner !== workerId
            || projected?.fencingToken !== fencingToken
            || typeof projected?.leaseExpiresAt !== "string"
            || Date.parse(projected.leaseExpiresAt) <= Date.parse(occurredAt)) {
            const error = new Error(`Worker no longer owns job ${jobId}`);
            error.code = "STALE_FENCING_TOKEN";
            throw error;
          }
        },
        settleJob: (input) => {
          transaction.assertJobLease(input);
          const projected = projections.get(projectionKey("job", input.jobId));
          if (!projected || !Number.isSafeInteger(projected.streamVersion)) {
            throw new Error(`Job ${input.jobId} 的投影不存在或版本无效`);
          }
          const payload = projected.payload && typeof projected.payload === "object"
            ? projected.payload
            : {};
          const executionId = typeof payload.executionId === "string" ? payload.executionId : undefined;
          const workspaceId = typeof projected.workspaceId === "string"
            ? projected.workspaceId
            : undefined;
          const {
            leaseOwner: _leaseOwner,
            leaseExpiresAt: _leaseExpiresAt,
            result: _priorResult,
            failure: _priorFailure,
            ...jobWithoutLease
          } = projected;
          const nextJob = {
            ...jobWithoutLease,
            status: input.outcome,
            ...(input.outcome === "completed"
              ? { result: input.value }
              : { failure: input.value }),
            streamVersion: projected.streamVersion + 1,
            updatedAt: input.occurredAt,
          };
          transaction.appendEvent({
            tenantId,
            aggregateType: "job",
            aggregateId: input.jobId,
            expectedStreamVersion: projected.streamVersion,
            type: `job.${input.outcome}`,
            actorId: `worker:${input.workerId}`,
            ...(executionId ? { executionId } : {}),
            generation: Number.isSafeInteger(projected.generation) ? projected.generation : 1,
            correlationId: `job:${input.jobId}:fence:${input.fencingToken}`,
            publicPayload: {
              projectionFacts: createProjectionFacts([{ namespace: "job", id: input.jobId, value: nextJob }]),
              ...(workspaceId ? { workspaceId } : {}),
              ...(executionId ? { executionId } : {}),
              jobId: input.jobId,
              kind: projected.kind,
              status: input.outcome,
              fencingToken: input.fencingToken,
            },
          });
          transaction.putProjection("job", input.jobId, nextJob);

          if (executionId && projected.kind === "agent.execution.run") {
            const execution = projections.get(projectionKey("execution", executionId));
            if (!execution || !Number.isSafeInteger(execution.streamVersion)) {
              throw new Error(`Execution ${executionId} 的投影不存在或版本无效`);
            }
            const failure = input.outcome === "failed"
              && input.value && typeof input.value === "object" && !Array.isArray(input.value)
              ? input.value
              : undefined;
            const failureCode = typeof failure?.code === "string" && failure.code
              ? failure.code
              : "WORKER_FAILED";
            const nextStatus = input.outcome === "completed" && input.value && typeof input.value === "object"
              && !Array.isArray(input.value) && input.value.status === "paused" ? "paused" : input.outcome;
            const alreadyTerminal = input.outcome === "failed"
              && (execution.status === "failed"
                || execution.status === "completed"
                || (execution.status === "cancelled" && failureCode === "EXECUTION_CANCELLED"));
            if (!alreadyTerminal) {
              const accepted = input.outcome === "completed"
                ? execution.status === "running"
                : execution.status === "running" || execution.status === "waiting_approval";
              if (!accepted) {
                throw new Error(`状态为 ${String(execution.status)} 的 Execution 不能标记为 ${input.outcome}`);
              }
              const nextExecution = {
                ...execution,
                status: nextStatus,
                ...(input.outcome === "failed" ? { failureCode } : {}),
                ...(nextStatus === "paused" ? {} : { finishedAt: input.occurredAt }),
                streamVersion: execution.streamVersion + 1,
                updatedAt: input.occurredAt,
              };
              transaction.appendEvent({
                tenantId,
                aggregateType: "execution",
                aggregateId: executionId,
                expectedStreamVersion: execution.streamVersion,
                type: `execution.${nextStatus}`,
                actorId: `worker:${input.workerId}`,
                executionId,
                generation: Number.isSafeInteger(execution.generation) ? execution.generation : 1,
                correlationId: `job:${input.jobId}:fence:${input.fencingToken}`,
                publicPayload: {
                  projectionFacts: createProjectionFacts([{ namespace: "execution", id: executionId, value: nextExecution }]),
                  ...(workspaceId ? { workspaceId } : {}),
                  jobId: input.jobId,
                  status: nextStatus,
                  ...(input.outcome === "failed" ? { failureCode } : {}),
                },
              });
              transaction.putProjection("execution", executionId, nextExecution);
            }
          }
          settledJobs.push(input);
          pendingJobs.delete(input.jobId);
          return Object.freeze({ ...input, settled: true });
        },
        invalidateJob: (input) => {
          const row = pendingJobs.get(input.jobId);
          const projected = projections.get(projectionKey("job", input.jobId));
          if (!row
            || (row.status !== "available" && row.status !== "leased")
            || !projected
            || projected.status !== row.status
            || safeInteger(projected.fencingToken, "fencing token")
              !== safeInteger(row.fencing_token, "fencing token")) {
            throw new Error(`Job ${input.jobId} 不是可失效的待执行 Job`);
          }
          const fencingToken = safeInteger(row.fencing_token, "fencing token") + 1;
          const invalidation = {
            ...input,
            previousStatus: row.status,
            previousFencingToken: safeInteger(row.fencing_token, "fencing token"),
            fencingToken,
          };
          invalidatedJobs.push(invalidation);
          pendingJobs.delete(input.jobId);
          return Object.freeze({
            ...input,
            invalidated: true,
            previousStatus: row.status,
            fencingToken,
          });
        },
      };

      const journal = this.#projectionJournal ? captureProjectionJournal(transaction, tenantId, this.#projectionJournal,
        [...projections].map(([key, value]) => { const [namespace, id] = splitPair(key, "投影"); return { namespace, id, value }; }), [...idempotency.values()]) : undefined;
      await journal?.prepare();
      guarded = guardedTransaction(journal?.transaction ?? transaction);
      const result = await work(guarded.transaction);
      // Compare only this tenant's authenticated history. Global unique indexes serialize
      // competing first claims without exposing any other tenant's data to the callback.
      if (exclusive.size) {
        const history = await client.query("select * from mn_v2.events where tenant_id = $1 order by position", [tenantId]);
        const current = replayExclusiveResourceClaims(history.rows.map(rowToEvent), this.#hmacKey, [{
          tenantId, position: safeInteger(head?.next_position ?? 1, "Event position") - 1,
          ...(head?.previous_digest ? { digest: String(head.previous_digest) } : {}),
        }]);
        for (const [key, { input, version }] of exclusive) {
          const prior = current.get(key);
          if (Boolean(prior) !== Boolean(version)) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_HISTORY_INVALID');
          if (prior && (prior.tenantId !== tenantId || prior.ownerAggregateType !== input.ownerAggregateType
              || prior.ownerAggregateId !== input.ownerAggregateId)) throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_CONFLICT');
        }
      }
      await journal?.flush(this.#now);

      for (const invalidation of invalidatedJobs) {
        const changed = await client.query(`
          update mn_v2.jobs set status = 'failed', failure_json = $1::jsonb,
            result_json = null, lease_owner = null, lease_expires_at = null,
            fencing_token = $2, updated_at = $3::timestamptz
          where tenant_id = $4 and job_id = $5 and status = $6 and fencing_token = $7
        `, [
          JSON.stringify(invalidation.reason),
          invalidation.fencingToken,
          invalidation.occurredAt,
          tenantId,
          invalidation.jobId,
          invalidation.previousStatus,
          invalidation.previousFencingToken,
        ]);
        if (changed.rowCount !== 1) {
          throw new Error(`Job ${invalidation.jobId} 在失效时状态已变化`);
        }
      }

      for (const settlement of settledJobs) {
        const changed = await client.query(settlement.outcome === "completed" ? `
          update mn_v2.jobs set status = 'completed', result_json = $1::jsonb,
            failure_json = null, lease_owner = null, lease_expires_at = null,
            updated_at = $2::timestamptz
          where job_id = $3 and status = 'leased' and lease_owner = $4 and fencing_token = $5
            and lease_expires_at > $2::timestamptz
        ` : `
          update mn_v2.jobs set status = 'failed', failure_json = $1::jsonb,
            result_json = null, lease_owner = null, lease_expires_at = null,
            updated_at = $2::timestamptz
          where job_id = $3 and status = 'leased' and lease_owner = $4 and fencing_token = $5
            and lease_expires_at > $2::timestamptz
        `, [
          JSON.stringify(settlement.value),
          settlement.occurredAt,
          settlement.jobId,
          settlement.workerId,
          settlement.fencingToken,
        ]);
        if (changed.rowCount !== 1) {
          const error = new Error(`Worker no longer owns job ${settlement.jobId}`);
          error.code = "STALE_FENCING_TOKEN";
          throw error;
        }
      }

      for (const key of deletedProjections) {
        const [namespace, id] = splitPair(key, "投影");
        await client.query(`
          delete from mn_v2.projections
          where tenant_id = $1 and namespace = $2 and projection_key = $3
        `, [tenantId, namespace, id]);
      }
      for (const [key, value] of changedProjections) {
        const [namespace, id] = splitPair(key, "投影");
        const version = Number.isSafeInteger(value?.streamVersion) ? value.streamVersion : 0;
        await client.query(`
          insert into mn_v2.projections (
            tenant_id, namespace, projection_key, stream_version, value_json, updated_at
          ) values ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
          on conflict (tenant_id, namespace, projection_key) do update set
            stream_version = excluded.stream_version,
            value_json = excluded.value_json,
            updated_at = excluded.updated_at
        `, [tenantId, namespace, id, version, JSON.stringify(value), this.#now()]);
      }
      for (const event of events) {
        await client.query(`
          insert into mn_v2.events (
            tenant_id, position, event_id, aggregate_type, aggregate_id, stream_version,
            event_type, occurred_at, actor_id, execution_id, generation, causation_id,
            correlation_id, public_payload, protected_payload_ref, previous_digest, digest, hmac
          ) values (
            $1, $2, $3::uuid, $4, $5, $6, $7, $8::timestamptz, $9, $10, $11, $12,
            $13, $14::jsonb, $15, $16, $17, $18
          )
        `, [
          event.tenantId, event.position, event.id, event.aggregateType, event.aggregateId,
          event.streamVersion, event.type, event.occurredAt, event.actorId,
          event.executionId ?? null, event.generation, event.causationId ?? null,
          event.correlationId, JSON.stringify(event.publicPayload),
          event.protectedPayloadRef ?? null, event.previousDigest ?? null, event.digest, event.hmac,
        ]);
      }
      for (const [streamKey, streamVersion] of changedStreams) {
        const [aggregateType, aggregateId] = streamKey.split("\0");
        await client.query(`
          insert into mn_v2.stream_heads (tenant_id, aggregate_type, aggregate_id, stream_version)
          values ($1, $2, $3, $4)
          on conflict (tenant_id, aggregate_type, aggregate_id) do update set
            stream_version = excluded.stream_version
        `, [tenantId, aggregateType, aggregateId, streamVersion]);
      }
      if (events.length) {
        await client.query(`
          update mn_v2.tenant_heads set next_position = $2, previous_digest = $3
          where tenant_id = $1
        `, [tenantId, nextPosition, previousDigest ?? null]);
      }
      for (const job of jobs) {
        const createdAt = this.#now();
        await client.query(`
          insert into mn_v2.jobs (
            job_id, tenant_id, workspace_id, kind, payload_json, status, attempts,
            available_at, fencing_token, idempotency_key, created_at, updated_at
          ) values (
            $1, $2, $3, $4, $5::jsonb, 'available', 0,
            $6::timestamptz, 0, $7, $8::timestamptz, $8::timestamptz
          )
        `, [
          job.id, tenantId, job.workspaceId ?? null, job.kind, JSON.stringify(job.payload),
          job.availableAt, job.idempotencyKey, createdAt,
        ]);
      }
      for (const message of outbox) {
        const createdAt = this.#now();
        await client.query(`
          insert into mn_v2.outbox (
            message_id, tenant_id, topic, payload_json, available_at, created_at
          ) values ($1, $2, $3, $4::jsonb, $5::timestamptz, $6::timestamptz)
        `, [
          message.id, tenantId, message.topic, JSON.stringify(message.payload),
          message.availableAt ?? createdAt, createdAt,
        ]);
      }
      for (const [, record] of changedIdempotency) {
        await client.query(`
          insert into mn_v2.idempotency (
            tenant_id, idempotency_key, request_hash, response_json, created_at
          ) values ($1, $2, $3, $4::jsonb, $5::timestamptz)
          on conflict (tenant_id, idempotency_key) do nothing
        `, [
          tenantId,
          idempotencyStorageKey(record.scope, record.key),
          record.requestDigest,
          JSON.stringify(record.response),
          record.createdAt,
        ]);
      }
      guarded.validate();
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      if (error.code === '23505' && ['resource_ownership_global', 'resource_ownership_stream'].includes(error.constraint))
        throw new ExclusiveResourceError('EXCLUSIVE_RESOURCE_CONFLICT');
      throw error;
    } finally {
      guarded?.close();
      client.release();
    }
  }

  async rebuildJournalProjections(tenantId) {
    return this.#rebuildProjections(tenantId, false);
  }

  async rebuildProjections(tenantId) {
    return this.#rebuildProjections(tenantId, true);
  }

  async #idempotencyRecords(client, tenantId) {
    const rows = await client.query("select idempotency_key, request_hash, response_json, created_at from mn_v2.idempotency where tenant_id = $1", [tenantId]);
    return rows.rows.map(row => {
      const [scope, key] = parseIdempotencyStorageKey(String(row.idempotency_key));
      return { tenantId, scope, key, requestDigest: String(row.request_hash), response: json(row.response_json), createdAt: iso(row.created_at) };
    });
  }

  async #restoreIdempotency(client, receipts) {
    for (const receipt of receipts) await client.query(`
      insert into mn_v2.idempotency (tenant_id, idempotency_key, request_hash, response_json, created_at)
      values ($1, $2, $3, $4::jsonb, $5)
      on conflict(tenant_id, idempotency_key) do update set request_hash = excluded.request_hash,
      response_json = excluded.response_json, created_at = excluded.created_at
    `, [receipt.tenantId, idempotencyStorageKey(receipt.scope, receipt.key), receipt.requestDigest, JSON.stringify(receipt.response), receipt.createdAt]);
  }

  /** The caller holds withOfflineDatabase's exclusive maintenance session. */
  async upgradeCoreProjectionProtection(tenantId, input) {
    if (!this.#projectionJournal) throw new Error("Projection journal is not configured");
    const client = await this.#pool.connect();
    try {
      await client.query("begin isolation level serializable");
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [tenantId]);
      const head = await client.query("select next_position, previous_digest from mn_v2.tenant_heads where tenant_id = $1 for update", [tenantId]);
      const position = safeInteger(head.rows[0]?.next_position ?? 1, "Event position") - 1;
      if (position !== input.expectedPosition) throw new Error("Core protection upgrade event position changed");
      const rows = await client.query("select * from mn_v2.events where tenant_id = $1 order by position", [tenantId]);
      const events = rows.rows.map(rowToEvent);
      if ((events.at(-1)?.digest ?? null) !== (head.rows[0]?.previous_digest ?? null)) throw new Error("Core protection upgrade event head integrity mismatch");
      const plan = await prepareCoreProjectionProtectionUpgrade({ ...this.#projectionJournal, ...input,
        tenantId, events, hmacKey: this.#hmacKey, idempotencyEntries: await this.#idempotencyRecords(client, tenantId) });
      await this.#restoreIdempotency(client, plan.idempotency);
      if (!plan.changes.length) {
        await client.query("commit");
        return { tenantId, fromPosition: position, position, upgradedRecords: 0, alreadyCurrent: true };
      }
      let nextPosition = position + 1;
      let previousDigest = plan.fromDigest;
      const occurredAt = this.#now();
      const runId = randomUUID();
      const append = async request => {
        const body = { schemaVersion: 1, id: randomUUID(), tenantId, position: nextPosition++, streamVersion: 1,
          occurredAt, actorId: input.actorId, generation: 0, correlationId: runId,
          ...request, ...(previousDigest ? { previousDigest } : {}) };
        const digest = computeEventDigest(body);
        const event = { ...body, digest, hmac: computeEventHmac(digest, this.#hmacKey) };
        await client.query(`insert into mn_v2.events (
          tenant_id, position, event_id, aggregate_type, aggregate_id, stream_version,
          event_type, occurred_at, actor_id, execution_id, generation, causation_id,
          correlation_id, public_payload, protected_payload_ref, previous_digest, digest, hmac
        ) values ($1,$2,$3::uuid,$4,$5,$6,$7,$8::timestamptz,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18)`,
        [event.tenantId, event.position, event.id, event.aggregateType, event.aggregateId, event.streamVersion,
          event.type, event.occurredAt, event.actorId, null, event.generation, event.causationId ?? null,
          event.correlationId, JSON.stringify(event.publicPayload), event.protectedPayloadRef ?? null,
          event.previousDigest ?? null, event.digest, event.hmac]);
        await client.query(`insert into mn_v2.stream_heads (tenant_id, aggregate_type, aggregate_id, stream_version)
          values ($1,$2,$3,1)`, [tenantId, event.aggregateType, event.aggregateId]);
        await client.query(`insert into mn_v2.outbox (message_id, tenant_id, topic, payload_json, available_at, created_at)
          values ($1,$2,$3,$4::jsonb,$5::timestamptz,$5::timestamptz)`,
        [`core-upgrade:${event.id}`, tenantId, event.type, JSON.stringify({ eventId: event.id, position: event.position }), occurredAt]);
        previousDigest = digest;
        return event;
      };
      const source = await append({ aggregateType: "storageMaintenance", aggregateId: runId,
        type: "storage.core_protection_upgraded", publicPayload: { fromPosition: plan.fromPosition,
          fromDigest: plan.fromDigest, protectedRecords: plan.changes.length } });
      for (const { fact, reference } of plan.changes) {
        await client.query("delete from mn_v2.projections where tenant_id = $1 and namespace = $2 and projection_key = $3",
          [tenantId, fact.namespace, fact.id]);
        if (fact.value !== null) await client.query(`insert into mn_v2.projections
          (tenant_id, namespace, projection_key, stream_version, value_json, updated_at)
          values ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
        [tenantId, fact.namespace, fact.id, reference.streamVersion, JSON.stringify(reference), occurredAt]);
        await append({ aggregateType: "projectionFact", aggregateId: randomUUID(), type: "projection.fact_committed",
          causationId: source.id, protectedPayloadRef: reference.protectedPayloadRef,
          publicPayload: { namespace: fact.namespace, resourceId: fact.id, deleted: fact.value === null } });
      }
      await client.query("update mn_v2.tenant_heads set next_position = $2, previous_digest = $3 where tenant_id = $1",
        [tenantId, nextPosition, previousDigest]);
      await client.query("commit");
      return { tenantId, fromPosition: position, position: nextPosition - 1, upgradedRecords: plan.changes.length, alreadyCurrent: false };
    } catch (error) { await client.query("rollback"); throw error; }
    finally { client.release(); }
  }

  async #rebuildProjections(tenantId, includeCore) {
    if (!this.#projectionJournal) throw new Error("Projection journal is not configured");
    const client = await this.#pool.connect();
    try {
      await client.query("begin isolation level serializable");
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [tenantId]);
      const head = await client.query("select next_position from mn_v2.tenant_heads where tenant_id = $1 for update", [tenantId]);
      const position = safeInteger(head.rows[0]?.next_position ?? 1, "Event position") - 1;
      const rows = await client.query("select * from mn_v2.events where tenant_id = $1 order by position", [tenantId]);
      const plan = await prepareJournalRebuild({ ...this.#projectionJournal, tenantId, events: rows.rows.map(rowToEvent),
        expectedPosition: position, hmacKey: this.#hmacKey });
      assertIdempotencyReplayCoverage(this.#projectionJournal, await this.#idempotencyRecords(client, tenantId), plan.idempotency);
      const core = includeCore ? replayCoreProjections(rows.rows.map(rowToEvent), tenantId, this.#hmacKey).records
        .filter(row => !isJournalNamespace(row.namespace, this.#projectionJournal)) : [];
      const namespaces = await client.query("select distinct namespace from mn_v2.projections where tenant_id = $1", [tenantId]);
      for (const row of namespaces.rows) if (isJournalNamespace(row.namespace, this.#projectionJournal)
        || (includeCore && CORE_PROJECTION_NAMESPACES.includes(row.namespace))) {
        await client.query("delete from mn_v2.projections where tenant_id = $1 and namespace = $2", [tenantId, row.namespace]);
      }
      for (const row of [...plan.projections, ...core]) await client.query(`
        insert into mn_v2.projections (tenant_id, namespace, projection_key, stream_version, value_json, updated_at)
        values ($1, $2, $3, $4, $5::jsonb, $6)
      `, [tenantId, row.namespace, row.id, row.value.streamVersion ?? 0, JSON.stringify(row.value), this.#now()]);
      await client.query("delete from mn_v2.idempotency where tenant_id = $1 and response_json->>'format' = 'muniu.projection.reference'", [tenantId]);
      for (const receipt of plan.idempotency) await client.query(`
        insert into mn_v2.idempotency (tenant_id, idempotency_key, request_hash, response_json, created_at)
        values ($1, $2, $3, $4::jsonb, $5)
        on conflict(tenant_id, idempotency_key) do update set request_hash = excluded.request_hash,
        response_json = excluded.response_json, created_at = excluded.created_at
      `, [tenantId, idempotencyStorageKey(receipt.scope, receipt.key), receipt.requestDigest, JSON.stringify(receipt.response), receipt.createdAt]);
      await client.query("commit");
      return { position, count: plan.projections.length + core.length };
    } catch (error) { await client.query("rollback"); throw error; }
    finally { client.release(); }
  }

  async readEvents(tenantId, afterPosition, limit) {
    return this.#eventPage(tenantId, afterPosition, limit, true);
  }

  async readEventHistory(tenantId, afterPosition, limit) {
    return this.#eventPage(tenantId, afterPosition, limit, false);
  }

  async #eventPage(tenantId, afterPosition, limit, enforceRetention) {
    if (!Number.isSafeInteger(afterPosition) || afterPosition < 0) throw new RangeError("事件游标无效");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError("事件页大小无效");
    const head = await this.#pool.query(`
      select next_position, retention_floor from mn_v2.tenant_heads where tenant_id = $1
    `, [tenantId]);
    const retentionFloor = safeInteger(head.rows[0]?.retention_floor ?? 1, "保留期游标");
    if (enforceRetention && afterPosition < retentionFloor - 1) {
      const error = new Error(`事件游标早于保留位置 ${retentionFloor}`);
      error.code = "EVENT_CURSOR_EXPIRED";
      error.retentionFloor = retentionFloor;
      throw error;
    }
    const page = await this.#pool.query(`
      select * from mn_v2.events where tenant_id = $1 and position > $2
      order by position asc limit $3
    `, [tenantId, afterPosition, limit]);
    const events = page.rows.map(rowToEvent);
    assertEventPageIntegrity(events, tenantId, afterPosition, limit,
      safeInteger(head.rows[0]?.next_position ?? 1, "Event position") - 1, this.#hmacKey);
    return {
      events,
      nextPosition: events.at(-1)?.position ?? afterPosition,
      retentionFloor,
    };
  }

  async close() {
    await this.#pool.end?.();
  }
}

export async function probePostgres(pool) {
  try {
    const result = await pool.query("select current_schema() as schema, 1 as ok");
    return Number(result.rows[0]?.ok) === 1;
  } catch {
    return false;
  }
}
