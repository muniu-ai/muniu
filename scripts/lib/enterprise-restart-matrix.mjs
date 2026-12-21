// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { AgentOsKernel, assertCurrentExecutionAuthorization, createBudgetAccount, reserveBudget, sha256 } from '@mn/kernel';
import { EnterpriseIdentityService, EnterprisePermissionService } from '@mn/enterprise-services';
import { createEnterpriseEventRepository } from '../../apps/host/dist/enterprise-event-repository.js';
import { EnterpriseBusinessService } from '../../apps/host/dist/enterprise-business.js';
import { EnterpriseOperatingService, OPERATING } from '../../apps/host/dist/enterprise-operating.js';
import { EnterpriseWecomRegistry, WECOM_CONNECTION_JOB_KIND } from '../../apps/host/dist/enterprise-wecom-registry.js';

const fixed = '2026-11-02T01:00:00.000Z', now = () => fixed;
function runtime({ store, cas, keyProvider, mode, tenantId }) {
  assert.match(tenantId, /^drill-[a-f0-9-]{36}$/u);
  assert.ok(['builtin', 'sales'].includes(mode));
  const repository = createEnterpriseEventRepository({ store, cas, keyProvider, allowExecutionEvents: true });
  const identity = new EnterpriseIdentityService({ repository, now });
  const operating = new EnterpriseOperatingService({ store, repository, now });
  const registry = new EnterpriseWecomRegistry({ store, repository, bridge: operating.bridge, now });
  const kernel = new AgentOsKernel(operating.bridge.store, { now });
  return { identity, operating, registry, kernel, repository,
    permissions: new EnterprisePermissionService({ repository, now }), business: new EnterpriseBusinessService({ repository, now }),
    admin: { tenantId, principalId: 'admin', sessionEpoch: 1 } };
}

export async function seedRound(input) {
  const { tenantId, mode } = input;
  const { identity, operating, registry, kernel, admin, permissions, business } = runtime(input);
  await identity.provision({ tenantId, name: '独立重启验收', maxMembers: 4, issuer: 'https://issuer.example.test/',
    administrator: { id: 'admin', subject: 'admin', displayName: '管理员' } });
  const workspace = await identity.createWorkspace(admin, 'workspace', { name: '重启验证主体', mode });
  const workspaceId = workspace.id, principalId = 'operator';
  const invitation = await identity.invite(admin, 'invite', { id: principalId, subject: principalId, displayName: '经办人', organizationAdmin: false });
  await identity.acceptInvitation({ ...admin, principalId }, 'accept', principalId, 1, invitation.token);
  if (mode === 'builtin') {
    await permissions.grantRole(admin, 'sales-role', { id: 'sales', workspaceId, principalId: 'admin', role: 'sales',
      scope: { kind: 'owned' }, operations: ['read', 'draft', 'write'], fieldClasses: ['public', 'price', 'contact'],
      expiresAt: '2026-11-03T01:00:00.000Z' });
    await business.execute({ actor: admin, workspaceId, actorKind: 'human', idempotencyKey: 'customer-create',
      command: { type: 'customer.create', id: 'recovered-customer', name: '合成恢复客户' } });
  }
  await operating.registerSource(admin, 'source', { id: 'recovery-source', tenantId, workspaceId, kind: 'internal' });
  // This connection has no credentials, no external socket and no consumer in the Kind fixture.
  await registry.configure(admin, workspaceId, 'channel', { id: 'recovery-channel', expectedStreamVersion: 0,
    corpId: tenantId, botId: 'recovery-bot', credentialRef: 'unbound-test-reference', enabled: true });
  const thread = await kernel.createThread(tenantId, principalId, 'thread', { workspaceId, pluginId: 'business', subject: '恢复授权核查' });
  const toolId = 'recovery.notice', resources = [{ namespace: 'test.scope', resourceId: 'item', digest: sha256(tenantId) }];
  const execution = await kernel.createExecution(tenantId, principalId, 'execution', { workspaceId, threadId: thread.id,
    pluginId: 'business', agentDefinitionId: 'recovery.check', modelBindingId: 'none', executionPrincipalId: 'agent:recovery',
    authority: { workspaceId, principalId: 'agent:recovery', toolIds: [toolId], dataScopes: resources, autoAllowedEffects: [],
      budget: { maxSubagentDepth: 0, maxSubagents: 0, maxTokens: 100, maxCostMinorUnits: '100', currency: 'CNY', maxDurationMs: 3600000 } } });
  const expiresAt = '2026-11-02T02:00:00.000Z';
  await operating.bridge.store.transact(tenantId, tx => {
    const common = { tenantId, workspaceId, principalId, occurredAt: fixed };
    const account = createBudgetAccount(tx, { ...common, scope: { namespace: 'goal', resourceId: 'round' },
      limit: { tokens: 100, costMinorUnits: '100', currency: 'CNY' }, expiresAt });
    reserveBudget(tx, { ...common, accountId: account.id, operationKey: 'recovery-reservation',
      amount: { tokens: 17, costMinorUnits: '9', currency: 'CNY' } });
    kernel.commandExecutionInTransaction(tx, tenantId, principalId, 'start', execution.id, execution.streamVersion, 'start');
    const authority = tx.getProjection('authority', execution.authorityId);
    const response = kernel.requestToolApprovalInTransaction(tx, tenantId, principalId, 'intent', {
      id: execution.id + ':notice', executionId: execution.id, generation: 1, toolId, toolVersion: '1',
      effectClass: 'external_side_effect', intent: '合成通知', normalizedArguments: {}, argumentsDigest: sha256({}),
      resourceRefs: resources, resourcesDigest: sha256(resources), authorityCommitment: authority.commitment, expiresAt });
    assert.equal(response.mode, 'approval');
  });
  await identity.commandMember(admin, 'disable', principalId, 2, { type: 'disable' });
}

export async function inspectRound(input) {
  const { tenantId, mode } = input;
  const { identity, operating, kernel, admin, repository, business } = runtime(input);
  const workspaces = await identity.listWorkspaces(admin);
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].mode, mode);
  const read = () => operating.bridge.store.transact(tenantId, tx => {
    const entries = {};
    for (const name of ['job', 'approval', 'budget.reservation', OPERATING.source, 'inbox']) {
      const list = tx.listProjections(name);
      assert.equal(list.length, 1);
      assert.equal(list[0].tenantId, tenantId);
      assert.equal(list[0].workspaceId, workspaces[0].id);
      entries[name] = list[0];
    }
    assert.equal(entries.job.kind, WECOM_CONNECTION_JOB_KIND);
    assert.equal(entries.job.status, 'available');
    assert.equal(entries.approval.status, 'pending');
    assert.equal(entries['budget.reservation'].status, 'reserved');
    assert.equal(entries['budget.reservation'].amount.tokens, 17);
    assert.equal(entries[OPERATING.source].id, 'recovery-source');
    assert.equal(entries.inbox.status, 'open');
    assert.equal(entries.inbox.executionId, entries.approval.executionId);
    const execution = tx.getProjection('execution', entries.approval.executionId);
    assert.equal(execution.status, 'waiting_approval');
    assert.throws(() => assertCurrentExecutionAuthorization(tx, execution), { code: 'EXECUTION_AUTHORIZATION_REVOKED' });
    return { digest: sha256(entries), approval: entries.approval };
  });
  const before = await read();
  await assert.rejects(kernel.decideApproval(tenantId, 'admin', 'retry', before.approval.id,
    before.approval.streamVersion, 'approve_once'), { code: 'EXECUTION_AUTHORIZATION_REVOKED' });
  const after = await read();
  assert.equal(after.digest, before.digest);
  const customer = mode === 'builtin' ? await business.get(admin, workspaces[0].id, 'customer', 'recovered-customer') : null;
  if (customer) assert.equal(customer.values.name, '合成恢复客户');
  const records = await repository.readSnapshot(tenantId);
  assert.ok(records.records.length > 0);
  const events = (await input.store.readEventHistory(tenantId, 0, 1000)).events;
  assert.ok(events.length < 1000);
  const refs = events.filter(event => event.protectedPayloadRef).map(event => event.protectedPayloadRef);
  assert.ok(refs.length > 0);
  return sha256({ digest: after.digest, customer, records: records.records, refs });
}
