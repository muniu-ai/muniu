// SPDX-License-Identifier: Apache-2.0
import type { EnterpriseContractTypes as Types, Approval, Execution, ExecutionAuthority, Job, ToolCallCommitment, ToolCallIntent } from '@mn/contracts';
import { EnterpriseError, type EnterpriseActor } from '@mn/enterprise-services';
import { AgentOsKernel, assertApprovalUsable, assertCurrentApprovalAuthorization, assertCurrentExecutionAuthorization,
  authorityAllowsIntent, commitBudgetReservation, markBudgetUnknown, releaseBudget, reserveBudget, settleBudget, recordToolAdmission, sha256, type KernelJobLeaseAssertion, type KernelTransaction } from '@mn/kernel';
import { ENTERPRISE_GOAL, type EnterpriseGoalRecord, type EnterpriseGoalService } from './enterprise-goals.js';
import { OPERATING, type OperatingBatch, type OperatingTrigger, type EnterpriseOperatingService } from './enterprise-operating.js';
import type { EvaluationAttempt } from './enterprise-evaluation.js';
import { WECOM_INGRESS, type EnterpriseWecomIngress } from './enterprise-wecom-ingress.js';
import type { WecomConnectionLease } from './enterprise-wecom-registry.js';
import { ENTERPRISE_AGENT_PREFIX } from './enterprise-kernel-bridge.js';

export const WECOM_NOTICE_JOB = 'enterprise.wecom.notice';
export const wecomNoticeKind = (tenant: string, workspace: string, connection: string) =>
  WECOM_NOTICE_JOB + '.' + sha256([tenant, workspace, connection]);
const noCharge = { tokens: 0, costMinorUnits: '0', currency: 'CNY' } as const;
const namespace = 'wecom.notice';
const toolId = 'wecom.send_employee_notice';
type NoticeView = Types['WecomNoticeView'];
interface Command {
  readonly kind: 'prepare' | 'decision' | 'reconcile'; readonly key: string; readonly workspaceId: string; readonly id: string;
  readonly input: Types['WecomNoticePreparation'] | Types['WecomNoticeDecision'] | Types['WecomNoticeReconciliation'];
}
type State = 'declined' | 'awaiting_approval' | 'queued' | 'committed' | 'accepted_by_channel' | 'needs_reconciliation' | 'blocked' | 'not_sent';
interface Notice {
  readonly id: string; readonly streamVersion: number; readonly tenantId: string; readonly workspaceId: string;
  readonly reviewedBy?: string; readonly connectionId: string; readonly owner: EnterpriseActor; readonly messageId: string; readonly goalId: string; readonly goalVersion: number;
  readonly operationKey: string; readonly digest: string; readonly executionId: string; readonly approvalId: string;
  readonly expiresAt: string; readonly committedAt?: string; readonly commitFence?: number; readonly reservationId?: string; readonly status: State; readonly jobId?: string; readonly receiptDigest?: string;
}
interface Packet {
  readonly cmd: 'aibot_send_msg'; readonly headers: { readonly req_id: string };
  readonly body: { readonly chatid: string; readonly msgtype: 'markdown'; readonly markdown: { readonly content: string } };
}
interface ReceiptReference {
  readonly committedAt?: string;
  readonly tenantId: string; readonly workspaceId: string; readonly connectionId: string;
  readonly operationKey: string; readonly digest: string;
}
export type WecomReceiptReader = (reference: ReceiptReference) => Promise<(ReceiptReference & {
  readonly outcome: 'accepted_by_channel' | 'not_sent'; readonly evidenceDigest: string;
}) | undefined>;
interface Options {
  /** Independently verified operator audit only. No local absence or transport error proves non-execution. */
  readonly readVerifiedReceipt?: WecomReceiptReader;
  readonly operating: EnterpriseOperatingService; readonly goals: EnterpriseGoalService;
  readonly ingress: EnterpriseWecomIngress; readonly origin: string;
}
const reject = (code: string): never => { throw new EnterpriseError(code, 409); };
const view = (n: Notice) => ({ id: n.id, operationKey: n.operationKey, status: n.status, streamVersion: n.streamVersion, digest: n.digest });
const owner = (a: EnterpriseActor) => ({ tenantId: a.tenantId, principalId: a.principalId, sessionEpoch: a.sessionEpoch });

/** Dispatch and receipt evidence are private. A browser can only request a scoped decision or an independent lookup. */
export class EnterpriseWecomNotices {
  private readonly kernel: AgentOsKernel;
  private readonly content: string;
  constructor(private readonly options: Options) {
    const url = new URL(options.origin);
    if (url.origin !== options.origin || url.protocol !== 'https:' || options.ingress.registry.bridge !== options.operating.bridge
        || options.goals.options.operating !== options.operating) reject('WECOM_NOTICE_CONFIG_INVALID');
    this.content = '木牛工作台有新进展，请登录后查看。' + url.origin + '/#attention';
    this.kernel = new AgentOsKernel(options.operating.bridge.store, { now: () => options.operating.now() });
  }
  private get(tx: KernelTransaction, tenant: string, id: string): Notice {
    const notice = tx.getProjection<Notice>(namespace, id);
    if (!notice || notice.id !== id || notice.tenantId !== tenant) throw new EnterpriseError('NOTICE_NOT_FOUND', 404);
    return notice;
  }
  private checkOwner(tx: KernelTransaction, actor: EnterpriseActor, n: Notice) {
    this.options.operating.actor(tx, actor, n.workspaceId);
    if (sha256(owner(actor)) !== sha256(n.owner)) throw new EnterpriseError('NOTICE_FORBIDDEN', 403);
  }
  private target(tx: KernelTransaction, actor: EnterpriseActor, goalId: string, version: number,
    messageId: string, connection?: WecomConnectionLease) {
    const { goals, operating, ingress } = this.options;
    const goal = goals.require(tx, goalId);
    operating.actor(tx, actor, goal.workspaceId);
    if (goal.streamVersion !== version || sha256(owner(actor)) !== sha256(owner(goal.owner)))
      reject('NOTICE_GOAL_CHANGED');
    goals.assertCurrent(tx, goal);
    const destination = (() => {
      try { return ingress.noticeDestination(tx, goal, messageId, connection); }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'STALE_FENCING_TOKEN')
          throw new EnterpriseError('NOTICE_CONNECTION_CHANGED', 409);
        throw error;
      }
    })();
    return { ...destination, workspaceId: goal.workspaceId,
      digest: sha256({ goalId, version, messageId, destination, content: this.content, toolId }) };
  }
  private intent(execution: Execution, authority: ExecutionAuthority, goalId: string, digest: string, expiresAt: string): ToolCallIntent {
    const resourceRefs = [{ namespace: 'wecom.notice.goal', resourceId: goalId, digest }];
    return { id: execution.id + ':notice', executionId: execution.id, generation: 1, toolId, toolVersion: '1',
      effectClass: 'external_side_effect', intent: '向原企业微信会话发送无业务正文的工作台提示',
      normalizedArguments: { goalId, digest }, argumentsDigest: sha256({ goalId, digest }),
      resourceRefs, resourcesDigest: sha256(resourceRefs), authorityCommitment: authority.commitment, expiresAt };
  }
  private write(tx: KernelTransaction, n: Notice, status: State, patch: Partial<Notice> = {}) {
    return this.options.operating.record<Notice>(tx, namespace, { ...n, ...patch, status, streamVersion: n.streamVersion + 1 },
      n.owner.principalId, 'wecom.notice_' + status);
  }
  /** Only a server-side join between an admitted message, its trigger and an adopted Goal can create a candidate. */
  private candidates(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string) {
    const pairs = new Map<string, { messageId: string; goalId: string; version: number }>();
    const byEvent = new Map<string, string[]>();
    for (const message of tx.listProjections<{ id: string; tenantId: string; workspaceId: string; status: string;
      sourceEventId: string; member: { actor: EnterpriseActor } }>(WECOM_INGRESS.message)) {
      if (message.tenantId !== actor.tenantId || message.workspaceId !== workspaceId || message.status !== 'admitted'
          || sha256(owner(actor)) !== sha256(owner(message.member.actor))) continue;
      const ids = byEvent.get(message.sourceEventId) ?? [];
      ids.push(message.id);
      byEvent.set(message.sourceEventId, ids);
    }
    if (!byEvent.size) return pairs;
    for (const goal of tx.listProjections<EnterpriseGoalRecord>(ENTERPRISE_GOAL)) {
      if (goal.tenantId !== actor.tenantId || goal.workspaceId !== workspaceId || !goal.initialEvaluation
          || !goal.policyOrigin || sha256(owner(goal.owner)) !== sha256(owner(actor))) continue;
      const evaluation = tx.getProjection<EvaluationAttempt>('operating.evaluation', goal.initialEvaluation.id);
      const batch = evaluation && tx.getProjection<OperatingBatch>(OPERATING.batch, evaluation.batchId);
      if (!batch || batch.tenantId !== actor.tenantId || batch.workspaceId !== workspaceId || evaluation?.goalId !== goal.id) continue;
      for (const id of batch.triggerIds) {
        const trigger = tx.getProjection<OperatingTrigger>(OPERATING.trigger, id);
        if (trigger?.eventType !== 'wecom.request' || trigger.tenantId !== actor.tenantId || trigger.workspaceId !== workspaceId) continue;
        for (const messageId of byEvent.get(trigger.sourceEventId) ?? []) {
          const key = sha256([actor.tenantId, goal.id, messageId]);
          pairs.set(key, { messageId, goalId: goal.id, version: goal.streamVersion });
        }
      }
    }
    return pairs;
  }

  private project(tx: KernelTransaction, actor: EnterpriseActor, workspaceId: string, admin: boolean,
    id: string, item: { goalId: string; version: number; messageId: string }, n?: Notice): NoticeView | undefined {
    const isOwner = !n || sha256(n.owner) === sha256(owner(actor));
    const reviewer = admin && !!n && (n.status === 'needs_reconciliation' || n.reviewedBy === actor.principalId);
    if (!isOwner && !reviewer) return;
    const { goalId, messageId, version } = item;
    const { operating, goals, readVerifiedReceipt } = this.options;
    let preview: ReturnType<EnterpriseWecomNotices['target']> | undefined;
    if (isOwner) {
      try {
        const selected = this.target(tx, actor, goalId, version, messageId);
        if (selected.workspaceId === workspaceId && (!n || selected.digest === n.digest)) preview = selected;
      } catch (error) {
        if (!(error instanceof EnterpriseError) || error.status >= 500) throw error;
      }
    }
    if (!preview && !n) return;
    const expiresAt = n?.expiresAt ?? goals.require(tx, goalId).spec.budget.deadline;
    const expired = Date.parse(operating.now()) >= Date.parse(expiresAt);
    const canDecide = !!preview && n?.status === 'awaiting_approval' && !expired;
    if (preview) {
      const selected = preview;
      tx.beforeCommit!(() => {
        if (this.target(tx, actor, goalId, version, messageId).digest !== selected.digest) reject('NOTICE_APPROVAL_STALE');
      });
    }
    return {
      id, workspaceId, goalVersion: version, goalTitle: preview ? goals.require(tx, goalId).spec.title : null,
      streamVersion: n?.streamVersion ?? 0, status: n?.status ?? 'candidate',
      destination: preview?.chatType ?? null,
      destinationHint: preview ? sha256([actor.tenantId, workspaceId, preview.connectionId, preview.chatId]).slice(0, 12) : null,
      content: preview ? this.content : null, operationKey: n?.operationKey ?? null,
      digest: n?.digest ?? preview!.digest, expiresAt, expired,
      receiptDigest: n?.receiptDigest ?? null, canDecide,
      canReconcile: !!readVerifiedReceipt && admin && n?.status === 'needs_reconciliation', reviewer: admin,
      receivedAt: preview ? tx.getProjection<{ receivedAt: string }>(WECOM_INGRESS.message, messageId)?.receivedAt ?? null : null,
      auditAvailable: !!readVerifiedReceipt && admin,
    };
  }

  async inbox(actor: EnterpriseActor, workspaceId: string, onlyId?: string): Promise<Types['WecomNoticeList']> {
    const { operating } = this.options;
    return operating.bridge.store.transact(actor.tenantId, tx => {
      const admin = operating.actor(tx, actor, workspaceId).organizationAdmin;
      tx.beforeCommit!(() => { operating.actor(tx, actor, workspaceId, admin); });
      const items: NoticeView[] = [];
      const existing = onlyId ? [tx.getProjection<Notice>(namespace, onlyId)] : tx.listProjections<Notice>(namespace);
      for (const n of existing) {
        if (!n || n.tenantId !== actor.tenantId || n.workspaceId !== workspaceId) continue;
        const value = this.project(tx, actor, workspaceId, admin, n.id, { goalId: n.goalId, messageId: n.messageId, version: n.goalVersion }, n);
        if (value) items.push(value);
      }
      if (!onlyId || !existing[0]) {
        for (const [id, pair] of this.candidates(tx, actor, workspaceId)) {
          if ((onlyId && onlyId !== id) || tx.getProjection(namespace, id)) continue;
          const value = this.project(tx, actor, workspaceId, admin, id, pair);
          if (value) items.push(value);
        }
      }
      if (onlyId && !items.length) throw new EnterpriseError('NOTICE_NOT_FOUND', 404);
      const priority = (row: NoticeView) => row.canDecide || row.status === 'needs_reconciliation' ? 0
        : row.status === 'candidate' ? 1 : ['queued', 'committed'].includes(row.status) ? 2 : 3;
      items.sort((a, b) => priority(a) - priority(b) || b.expiresAt.localeCompare(a.expiresAt) || a.id.localeCompare(b.id));
      return { items: items.slice(0, 100), hasMore: items.length > 100 };
    });
  }

  private replay(tx: KernelTransaction, actor: EnterpriseActor, request: Command, n?: Notice) {
    const { operating } = this.options;
    const authorize = () => {
      operating.actor(tx, actor, request.workspaceId, request.kind === 'reconcile');
      if (n && (n.workspaceId !== request.workspaceId || n.tenantId !== actor.tenantId || n.id !== request.id
          || (request.kind !== 'reconcile' && sha256(owner(actor)) !== sha256(n.owner)))) throw new EnterpriseError('NOTICE_NOT_FOUND', 404);
    };
    authorize();
    tx.beforeCommit!(authorize);
    const old = tx.getIdempotency('wecom.workbench:' + sha256(owner(actor)), request.key);
    if (!old) return;
    if (old.requestDigest !== sha256(request)) reject('IDEMPOTENCY_KEY_REUSED');
    return old.response as ReturnType<typeof view>;
  }
  private finish(tx: KernelTransaction, actor: EnterpriseActor, request: Command | undefined, n: Notice) {
    const response = view(n);
    if (request) tx.putIdempotency({ tenantId: actor.tenantId, scope: 'wecom.workbench:' + sha256(owner(actor)),
      key: request.key, requestDigest: sha256(request), response, createdAt: this.options.operating.now() });
    return response;
  }

  async prepareCandidate(actor: EnterpriseActor, workspaceId: string, id: string, key: string, input: Types['WecomNoticePreparation']) {
    const request: Command = { workspaceId, id, key, input, kind: 'prepare' };
    return this.options.operating.bridge.store.transact(actor.tenantId, tx => {
      const n = tx.getProjection<Notice>(namespace, id);
      const old = this.replay(tx, actor, request, n);
      if (old) return old;
      if (n) reject('STREAM_VERSION_CONFLICT');
      const pair = this.candidates(tx, actor, workspaceId).get(id);
      if (!pair) throw new EnterpriseError('NOTICE_NOT_FOUND', 404);
      if (pair.version !== input.expectedGoalVersion || input.expectedStreamVersion !== 0) reject('STREAM_VERSION_CONFLICT');
      const check = this.target(tx, actor, pair.goalId, pair.version, pair.messageId);
      if (check.digest !== input.digest || check.workspaceId !== workspaceId) reject('NOTICE_APPROVAL_STALE');
      return this.prepareInTransaction(tx, actor, { ...pair, expectedGoalVersion: pair.version }, request);
    });
  }

  async read(actor: EnterpriseActor, id: string) {
    return this.options.operating.bridge.store.transact(actor.tenantId, tx => {
      const notice = this.get(tx, actor.tenantId, id);
      this.checkOwner(tx, actor, notice);
      tx.beforeCommit!(() => this.checkOwner(tx, actor, notice));
      return view(notice);
    });
  }
  async prepare(actor: EnterpriseActor, input: { goalId: string; expectedGoalVersion: number; messageId: string }) {
    return this.options.operating.bridge.store.transact(actor.tenantId, tx => this.prepareInTransaction(tx, actor, input));
  }
  private prepareInTransaction(tx: KernelTransaction, actor: EnterpriseActor,
    input: { goalId: string; expectedGoalVersion: number; messageId: string }, request?: Command) {
    const { goalId, expectedGoalVersion: version, messageId } = structuredClone(input);
    const { operating, goals } = this.options;
    const { tenantId, principalId } = actor;
    const id = sha256([tenantId, goalId, messageId]);
    const prior = tx.getProjection<Notice>(namespace, id);
    if (prior) {
      this.checkOwner(tx, actor, prior);
      if (prior.goalVersion !== version) reject('NOTICE_GOAL_CHANGED');
      return view(prior);
    }
    const { workspaceId, connectionId, digest } = this.target(tx, actor, goalId, version, messageId);
    tx.beforeCommit!(() => {
      if (this.target(tx, actor, goalId, version, messageId).digest !== digest) reject('NOTICE_GOAL_CHANGED');
    });
    const key = 'notice-' + id;
    const ttl = Math.min(900000, Date.parse(goals.require(tx, goalId).spec.budget.deadline) - Date.parse(operating.now()));
    if (!Number.isSafeInteger(ttl) || ttl <= 0) reject('NOTICE_EXPIRED');
    const expiresAt = new Date(Date.parse(operating.now()) + ttl).toISOString();
    const thread = this.kernel.createThreadInTransaction(tx, tenantId, principalId, key,
      { workspaceId, pluginId: 'business', subject: '企业微信工作台提示' });
    const agent = ENTERPRISE_AGENT_PREFIX + key;
    const execution = this.kernel.createExecutionInTransaction(tx, tenantId, principalId, key, {
      workspaceId, pluginId: 'business', agentDefinitionId: 'business.wecom-notice', modelBindingId: 'none',
      threadId: thread.id, executionPrincipalId: agent,
      authority: { workspaceId, principalId: agent, toolIds: [toolId], autoAllowedEffects: [],
        dataScopes: [{ namespace: 'wecom.notice.goal', resourceId: goalId, digest }],
        budget: { maxSubagentDepth: 0, maxSubagents: 0, maxTokens: 0, maxCostMinorUnits: '0', currency: 'CNY', maxDurationMs: ttl } },
    });
    this.kernel.commandExecutionInTransaction(tx, tenantId, principalId, key, execution.id, execution.streamVersion, 'start');
    const authority = tx.getProjection<ExecutionAuthority>('authority', execution.authorityId)!;
    const approval = this.kernel.requestToolApprovalInTransaction(tx, tenantId, principalId, key,
      this.intent(execution, authority, goalId, digest, expiresAt));
    if (approval.mode !== 'approval') throw new EnterpriseError('NOTICE_APPROVAL_REQUIRED', 403);
    return this.finish(tx, actor, request, operating.record<Notice>(tx, namespace, { id, tenantId, workspaceId, connectionId, owner: owner(actor), streamVersion: 1,
      goalId, goalVersion: version, messageId, digest, operationKey: key, executionId: execution.id,
      approvalId: approval.approval.id, status: 'awaiting_approval', expiresAt }, principalId, 'wecom.notice_prepared'));
  }
  async approve(actor: EnterpriseActor, id: string, expectedVersion: number, digest: string) {
    return this.decide(actor, id, expectedVersion, digest, 'approve_once');
  }
  async decide(actor: EnterpriseActor, id: string, expectedVersion: number, digest: string,
    decision: 'approve_once' | 'deny', request?: Command) {
    const { operating } = this.options;
    const { tenantId, principalId } = actor;
    return operating.bridge.store.transact(tenantId, tx => {
      const n = this.get(tx, tenantId, id);
      const previous = request && this.replay(tx, actor, request, n);
      if (previous) return previous;
      this.checkOwner(tx, actor, n);
      const verify = () => {
        if (Date.parse(n.expiresAt) <= Date.parse(operating.now())) reject('NOTICE_APPROVAL_EXPIRED');
        if (n.digest !== digest || this.target(tx, actor, n.goalId, n.goalVersion, n.messageId).digest !== digest)
          reject('NOTICE_APPROVAL_STALE');
      };
      verify(); tx.beforeCommit!(verify);
      if (n.status !== 'awaiting_approval' || n.streamVersion !== expectedVersion) reject('STREAM_VERSION_CONFLICT');
      const approval = tx.getProjection<Approval>('approval', n.approvalId)!;
      if (approval.executionId !== n.executionId || approval.workspaceId !== n.workspaceId) reject('NOTICE_APPROVAL_STALE');
      this.kernel.decideApprovalInTransaction(tx, tenantId, principalId, n.operationKey, approval.id,
        approval.streamVersion, decision);
      if (decision === 'deny') return this.finish(tx, actor, request, this.write(tx, n, 'declined'));
      const jobId = 'wecom-notice:' + id, now = operating.now();
      const accountId = this.options.goals.require(tx, n.goalId).accountId;
      if (!accountId) throw new EnterpriseError('NOTICE_ACCOUNT_UNAVAILABLE', 409);
      const reservation = reserveBudget(tx, { tenantId, workspaceId: n.workspaceId, principalId,
        occurredAt: now, accountId, operationKey: n.operationKey, amount: noCharge });
      if (reservation.status !== 'reserved') reject('NOTICE_BUDGET_ALREADY_USED');
      const job: Job & { workspaceId: string } = { id: jobId, tenantId, workspaceId: n.workspaceId, streamVersion: 1,
        kind: wecomNoticeKind(tenantId, n.workspaceId, n.connectionId),
        payload: { noticeId: id, executionId: n.executionId }, status: 'available', attempts: 0,
        availableAt: now, fencingToken: 0, idempotencyKey: n.operationKey, createdAt: now, updatedAt: now };
      tx.putJob(job);
      operating.record(tx, 'job', job, principalId, 'job.queued');
      return this.finish(tx, actor, request, this.write(tx, n, 'queued', { jobId, reservationId: reservation.id }));
    });
  }
  async reconcile(actor: EnterpriseActor, id: string, expectedVersion: number, request?: Command) {
    const { operating, readVerifiedReceipt } = this.options;
    const { store } = operating.bridge;
    const scope = (tx: KernelTransaction) => {
      const n = this.get(tx, actor.tenantId, id);
      operating.actor(tx, actor, n.workspaceId, true);
      if (request && (n.workspaceId !== request.workspaceId || request.id !== n.id)) throw new EnterpriseError('NOTICE_NOT_FOUND', 404);
      if (request && request.input.digest !== n.digest) reject('NOTICE_APPROVAL_STALE');
      if (n.streamVersion !== expectedVersion || n.status !== 'needs_reconciliation') reject('NOTICE_NOT_PENDING');
      const { tenantId, workspaceId, connectionId, operationKey, digest } = n;
      return { tenantId, workspaceId, connectionId, operationKey, digest, ...(n.committedAt ? { committedAt: n.committedAt } : {}) };
    };
    const start = await store.transact(actor.tenantId, tx => {
      const previous = request && this.replay(tx, actor, request, this.get(tx, actor.tenantId, id));
      if (previous) return { previous };
      const expected = scope(tx);
      tx.beforeCommit!(() => { scope(tx); });
      return { expected };
    });
    if (start.previous) return start.previous;
    const expected = start.expected;
    if (!readVerifiedReceipt) throw new EnterpriseError('NOTICE_AUDIT_NOT_CONFIGURED', 503);
    const receipt = structuredClone(await readVerifiedReceipt(Object.freeze({ ...expected })));
    if (!receipt || !['accepted_by_channel', 'not_sent'].includes(receipt.outcome)
        || typeof receipt.evidenceDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(receipt.evidenceDigest)
        || (Object.keys(expected) as (keyof ReceiptReference)[]).some(key => receipt[key] !== expected[key]))
      throw new EnterpriseError('NOTICE_EVIDENCE_MISMATCH', 409);
    return store.transact(actor.tenantId, tx => {
      const previous = request && this.replay(tx, actor, request, this.get(tx, actor.tenantId, id));
      if (previous) return previous;
      if (sha256(scope(tx)) !== sha256(expected)) reject('NOTICE_NOT_PENDING');
      const n = this.get(tx, actor.tenantId, id), now = operating.now();
      tx.beforeCommit!(() => { operating.actor(tx, actor, n.workspaceId, true); });
      const execution = tx.getProjection<Execution>('execution', n.executionId);
      if (!execution || execution.status !== 'needs_reconciliation' || execution.tenantId !== n.tenantId
          || execution.workspaceId !== n.workspaceId) throw new EnterpriseError('NOTICE_EXECUTION_MISMATCH', 409);
      settleBudget(tx, { tenantId: n.tenantId, workspaceId: n.workspaceId, principalId: n.owner.principalId,
        operationKey: n.operationKey, reservationId: n.reservationId!, occurredAt: now, usage: noCharge,
        evidenceDigest: receipt.evidenceDigest });
      recordToolAdmission(tx, execution, execution.id + ':notice', 'settled', now);
      operating.record(tx, 'execution', { ...execution, streamVersion: execution.streamVersion + 1,
        status: receipt.outcome === 'accepted_by_channel' ? 'completed' : 'failed', updatedAt: now },
        actor.principalId, 'execution.reconciled');
      return this.finish(tx, actor, request, operating.record<Notice>(tx, namespace, { ...n, reviewedBy: actor.principalId, status: receipt.outcome, streamVersion: n.streamVersion + 1,
        receiptDigest: receipt.evidenceDigest }, actor.principalId, 'wecom.notice_reconciled'));
    });
  }

  private async blockUnsent(tenantId: string, id: string, claimed: KernelJobLeaseAssertion) {
    const { operating } = this.options;
    await operating.bridge.store.transact(tenantId, tx => {
      const n = this.get(tx, tenantId, id);
      if (n.status !== 'queued' || n.jobId !== claimed.jobId) return;
      const now = operating.now();
      tx.assertJobLease!({ ...claimed, occurredAt: now });
      const execution = tx.getProjection<Execution>('execution', n.executionId)!;
      if (execution.status !== 'running' || tx.getProjection('toolAdmission', execution.id + ':' + execution.id + ':notice'))
        reject('NOTICE_STATE_INVALID');
      releaseBudget(tx, { tenantId, workspaceId: n.workspaceId, principalId: n.owner.principalId,
        reservationId: n.reservationId!, occurredAt: now, operationKey: n.operationKey });
      this.kernel.commandExecutionInTransaction(tx, tenantId, n.owner.principalId,
        n.operationKey + ':stop', execution.id, execution.streamVersion, 'cancel');
      this.write(tx, n, 'blocked');
      tx.settleJob!({ ...claimed, occurredAt: now, outcome: 'failed', value: { code: 'NOTICE_PERMISSION_CHANGED' } });
    });
  }

  async dispatch(tenantId: string, id: string, job: KernelJobLeaseAssertion, connection: WecomConnectionLease,
    post: (packet: Packet) => Promise<unknown>) {
    const { operating } = this.options;
    const store = operating.bridge.store;
    const claimed = structuredClone(job), session = structuredClone(connection);
    const commit = await store.transact(tenantId, tx => {
      const n = this.get(tx, tenantId, id);
      if (n.jobId !== claimed.jobId) reject('NOTICE_JOB_MISMATCH');
      if (n.status === 'committed' && n.commitFence !== undefined && claimed.fencingToken > n.commitFence) {
        tx.assertJobLease!({ ...claimed, occurredAt: operating.now() });
        return undefined;
      }
      if (n.status !== 'queued') reject('NOTICE_ALREADY_COMMITTED');
      const current = tx.getProjection<Job>('job', claimed.jobId);
      if (!current || current.kind !== wecomNoticeKind(tenantId, n.workspaceId, n.connectionId) || current.payload.noticeId !== id || current.payload.executionId !== n.executionId
          || current.tenantId !== tenantId || current.workspaceId !== n.workspaceId) reject('NOTICE_JOB_MISMATCH');
      const execution = tx.getProjection<Execution>('execution', n.executionId)!;
      const authority = tx.getProjection<ExecutionAuthority>('authority', execution.authorityId)!;
      const approval = tx.getProjection<Approval>('approval', n.approvalId)!;
      const intent = this.intent(execution, authority, n.goalId, n.digest, n.expiresAt);
      const stored = tx.getProjection<ToolCallCommitment>('toolIntent', intent.id)!;
      const verify = () => {
        tx.assertJobLease!({ ...claimed, occurredAt: operating.now() });
        const target = this.target(tx, n.owner, n.goalId, n.goalVersion, n.messageId, session);
        if (target.digest !== n.digest || execution.status !== 'running' || execution.generation !== 1
            || execution.initiatedBy !== n.owner.principalId || execution.workspaceId !== n.workspaceId
            || execution.tenantId !== tenantId || approval.decidedBy !== n.owner.principalId
            || approval.workspaceId !== n.workspaceId || approval.tenantId !== tenantId
            || authorityAllowsIntent(authority, intent) !== 'approval') reject('NOTICE_APPROVAL_STALE');
        assertCurrentExecutionAuthorization(tx, execution);
        assertCurrentApprovalAuthorization(tx, approval);
        assertApprovalUsable(approval, { ...stored, normalizedArguments: intent.normalizedArguments }, intent, operating.now());
        return target.chatId;
      };
      const chatid = verify();
      tx.beforeCommit!(() => { verify(); });
      if (!n.reservationId) throw new EnterpriseError('NOTICE_ACCOUNT_UNAVAILABLE', 409);
      commitBudgetReservation(tx, { tenantId, workspaceId: n.workspaceId, principalId: n.owner.principalId,
        occurredAt: operating.now(), operationKey: n.operationKey, reservationId: n.reservationId });
      recordToolAdmission(tx, execution, intent.id, 'started', operating.now());
      this.write(tx, n, 'committed', { commitFence: claimed.fencingToken, committedAt: operating.now() });
      return { cmd: 'aibot_send_msg' as const, headers: { req_id: n.operationKey },
        body: { chatid, msgtype: 'markdown' as const, markdown: { content: this.content } } };
    }).catch(async (error: unknown) => {
      if (error instanceof EnterpriseError && ['WECOM_MEMBER_MAPPING_UNAVAILABLE', 'NOTICE_PERMISSION_CHANGED',
        'NOTICE_SOURCE_UNAVAILABLE', 'NOTICE_GOAL_CHANGED', 'NOTICE_APPROVAL_STALE', 'NOTICE_CONNECTION_CHANGED',
        'GOAL_AUTHORIZATION_CHANGED', 'OBJECT_ACCESS_DENIED'].includes(error.code)) {
        await this.blockUnsent(tenantId, id, claimed);
      }
      throw error;
    });
    // Only a matching positive server receipt establishes acceptance. No retries.
    let receipt: unknown;
    if (commit) {
      try { receipt = await post(structuredClone(commit)); } catch { /* Unknown outcome is retained. */ }
    }
    const ack = receipt as { cmd?: unknown; headers?: { req_id?: string }; errcode?: number } | undefined;
    const success = !!commit && ack?.cmd === undefined && ack?.headers?.req_id === commit.headers.req_id && ack?.errcode === 0;
    return store.transact(tenantId, tx => {
      const n = this.get(tx, tenantId, id);
      if (n.status !== 'committed' || n.jobId !== claimed.jobId) reject('NOTICE_ALREADY_COMMITTED');
      const now = operating.now();
      tx.assertJobLease!({ ...claimed, occurredAt: now });
      const execution = tx.getProjection<Execution>('execution', n.executionId)!;
      const status = success ? 'accepted_by_channel' as const : 'needs_reconciliation' as const;
      const budget = { tenantId, workspaceId: n.workspaceId, principalId: n.owner.principalId,
        operationKey: n.operationKey, reservationId: n.reservationId!, occurredAt: now };
      const receiptDigest = sha256({ operationKey: n.operationKey, code: 0 });
      if (success) {
        recordToolAdmission(tx, execution, execution.id + ':notice', 'settled', now);
        settleBudget(tx, { ...budget, usage: noCharge, evidenceDigest: receiptDigest });
      } else markBudgetUnknown(tx, budget);
      operating.record(tx, 'execution', { ...execution, status: success ? 'completed' : 'needs_reconciliation',
        streamVersion: execution.streamVersion + 1, updatedAt: now }, execution.initiatedBy,
        success ? 'execution.completed' : 'execution.needs_reconciliation');
      const updated = this.write(tx, n, status, success ? { receiptDigest } : {});
      tx.settleJob!({ ...claimed, occurredAt: now, outcome: success ? 'completed' : 'failed', value: { status } });
      return view(updated);
    });
  }
}
