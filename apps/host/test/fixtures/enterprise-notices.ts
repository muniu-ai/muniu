// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import type test from 'node:test';
import { randomUUID } from 'node:crypto';
import { AgentOsWorker } from '@mn/worker';
import { EnterpriseEvaluationRuntime } from '../../src/enterprise-evaluation.js';
import { EnterpriseQuotaService } from '@mn/enterprise-services';
import { fixture } from './business.js';
import { EnterpriseOperatingService } from '../../src/enterprise-operating.js';
import { EnterpriseGoalService } from '../../src/enterprise-goals.js';

export async function setup(t: Pick<test.TestContext, 'after'>, issuer?: string) {
  const f = await fixture(t, true, true, issuer), base = await f.base(), operating = new EnterpriseOperatingService({ store: f.store, repository: f.repository, now: f.now });
  const quotas = new EnterpriseQuotaService({ repository: f.repository, now: f.now });
  const limits = { parallelNodes: 6, totalNodes: 32, totalAttempts: 64, automaticReplans: 3, tenantRunningNodes: 20, tokens: 1000, costMinorUnits: '100', currency: 'CNY' as const, evaluationDailyTokens: 100, evaluationDailyCostMinorUnits: '10', singleEvaluationTokens: 10, singleEvaluationCostMinorUnits: '1', validFrom: '2026-11-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z' };
  await quotas.provision('tenant', 'platform', 0, limits); await quotas.configure(f.admin, 'quota', f.workspace.id, 0, limits);
  const model = { id: 'model', version: 1, providerId: 'openai' as const, modelId: 'fixture-model', secretRef: 'fixture://enterprise/model', mode: 'test_fixture' as const };
  const goals = new EnterpriseGoalService({ operating, modelsFor: () => [model] });
  const budget = { maxTokens: 100, maxCostMinor: 10, currency: 'CNY' as const, deadline: '2026-12-01T00:00:00.000Z' };
  const input = { title: '检查商机', message: '输出有来源的风险清单', sources: [{ reference: base.opportunity.reference, fields: ['title'] }], acceptanceCriteria: ['覆盖已授权商机'], budget, capabilityIds: ['business.analyze', 'business.review'], modelBindingIds: ['model'] };
  const node = (id: string, dependsOn: readonly string[] = []) => ({ id, dependsOn, capabilityId: 'business.analyze', capabilityVersion: '1', modelBindingId: 'model', inputRefs: [base.opportunity.reference], budget: { ...budget, maxTokens: 10, maxCostMinor: 1 }, acceptanceCriteria: ['引用来源'], effect: 'read' as const });
  return { ...f, base, operating, goals, input, node, model, quotas, limits };
}

import { EnterpriseWecomRegistry, WECOM_CONNECTION_JOB_KIND } from '../../src/enterprise-wecom-registry.js';
import { EnterpriseWecomIngress, WECOM_INGRESS_JOB_KIND } from '../../src/enterprise-wecom-ingress.js';
import { EnterpriseWecomNotices } from '../../src/enterprise-wecom-notices.js';

export async function noticeFixture(t: Pick<test.TestContext, 'after'>, notification: 'source' | 'none' = 'source', issuer?: string) {
  const f = await setup(t, issuer), actor = f.actor('sales');
  const registry = new EnterpriseWecomRegistry({ store: f.store, repository: f.repository, now: f.now, bridge: f.operating.bridge });
  const ingress = new EnterpriseWecomIngress({ registry, operating: f.operating });
  const workspaceId = f.workspace.id;
  const config = { id: 'bot', expectedStreamVersion: 0, corpId: 'corp-a', botId: 'bot-a', credentialRef: 'reference-a', enabled: true };
  const connection = await registry.configure(f.admin, workspaceId, 'register-bot', config);
  await registry.bindMember(f.admin, workspaceId, config.id, 'bind-user', { userId: 'wx-sales', principalId: 'sales', expectedStreamVersion: 0 });
  const source = ingress.source(connection);
  await f.operating.registerSource(f.admin, 'source', source);
  await f.operating.writePolicy(f.admin, workspaceId, 'policy', { id: 'work', expectedStreamVersion: 0, responsiblePrincipalId: 'sales',
    sourceIds: [source.id], eventTypes: ['wecom.request'], sources: f.input.sources, mode: 'execute', validUntil: f.input.budget.deadline,
    evaluation: { tokens: 10, costMinorUnits: '1', currency: 'CNY' }, notification, work: f.input });
  await f.operating.controlPolicy(actor, workspaceId, 'work', 'accept', 1, 'accept');
  const claim = async (kind: string) => {
    const job = await f.store.claimJob('connector', f.now(), { tenantId: 'tenant', kinds: [kind] });
    assert.ok(job);
    return { jobId: job.id, workerId: 'connector', fencingToken: job.fencingToken, occurredAt: f.now() };
  };
  const lease = { ...await claim(WECOM_CONNECTION_JOB_KIND), configurationVersion: 1, credentialVersion: 1 };
  const { messageId } = await ingress.receive('tenant', workspaceId, config.id, lease, JSON.stringify({
    cmd: 'aibot_msg_callback', headers: { req_id: 'r' }, body: { msgid: 'message-id', aibotid: config.botId, chattype: 'group',
      chatid: 'group-only', from: { userid: 'wx-sales' }, msgtype: 'text', text: { content: 'SYNTHETIC_PRIVATE_TEXT 目标含金额 567890' } },
  }));
  assert.equal((await ingress.process('tenant', messageId, await claim(WECOM_INGRESS_JOB_KIND))).status, 'admitted');
  const evaluation = new EnterpriseEvaluationRuntime({ operating: f.operating, protection: { cas: f.cas, keyProvider: f.keyProvider },
    modelFor: () => f.model, secretStore: { async read() { return randomUUID(); } },
    quote: async () => ({ inputTokenLimit: 4, maxOutputTokens: 6, rates: { id: 'test', currency: 'CNY',
      inputNanoMinorUnitsPerToken: '100000000', cachedInputNanoMinorUnitsPerToken: '100000000', outputNanoMinorUnitsPerToken: '100000000' } }),
    invoke: async input => {
      const body = JSON.parse(input.request.messages.at(-1)!.content as string);
      return { text: JSON.stringify({ candidate: true, summary: '候选', citations: [{ triggerId: body.triggers[0].id }] }),
        toolCalls: [], usage: { inputTokens: 2, cachedInputTokens: 0, outputTokens: 1 } };
    } });
  await evaluation.dispatch('tenant');
  const worker = new AgentOsWorker({ id: 'evaluate', store: evaluation.workerStore(f.store), now: () => new Date(f.now()),
    lock: { engineLockDigest: 'fixture', expectedEngineLockDigest: 'fixture', pluginLockDigest: 'fixture', expectedPluginLockDigest: 'fixture' },
    handlers: { 'enterprise.evaluation': evaluation.workerHandler() } });
  assert.equal((await worker.pollOnce()).status, 'completed');
  await f.goals.adoptPolicies('tenant');
  const goal = (await f.goals.list(actor, workspaceId)).goals[0]!;
  assert.ok(goal);
  const notices = new EnterpriseWecomNotices({ operating: f.operating, goals: f.goals, ingress, origin: 'https://suite.example.test' });
  const prepare = () => notices.prepare(actor, { messageId, goalId: goal.id, expectedGoalVersion: goal.streamVersion });
  return { ...f, ingress, registry, notices, lease, goal, owner: actor, messageId, prepare, claim };
}
