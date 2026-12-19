// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AgentOsKernel, InMemoryKernelStore, assertCurrentExecutionAuthorization,
  assertCurrentApprovalAuthorization } from '@mn/kernel';
import { createKindCodingWorkspace } from '../lib/kind-coding-workspace.mjs';

test('Kind Coding 发起人和批准人具有真实的当前身份与成员关系，撤权后都被拒绝', async () => {
  const store = new InMemoryKernelStore(), kernel = new AgentOsKernel(store);
  const tenantId = 'coding-proof-' + randomUUID(), actor = 'fixture-owner';
  const { id: workspaceId } = await createKindCodingWorkspace({ kernel, store, tenantId });
  const authorize = tx => assertCurrentExecutionAuthorization(tx, { tenantId, workspaceId, initiatedBy: actor });
  const approve = tx => assertCurrentApprovalAuthorization(tx, { tenantId, workspaceId, decidedBy: actor });
  await store.transact(tenantId, tx => {
    authorize(tx);
    approve(tx);
    const principal = tx.getProjection('principal', actor);
    tx.putProjection('principal', actor, { ...principal, disabledAt: new Date().toISOString() });
    assert.throws(() => authorize(tx), { code: 'EXECUTION_AUTHORIZATION_REVOKED' });
    assert.throws(() => approve(tx), { code: 'APPROVER_AUTHORIZATION_REVOKED' });
  });
  const { events } = await store.readEvents(tenantId, 0, 20);
  assert.equal(events[0].type, 'principal.fixture_registered');
  assert.equal(events[0].aggregateId, actor);
  await assert.rejects(createKindCodingWorkspace({ kernel, store, tenantId }));
  await assert.rejects(createKindCodingWorkspace({ kernel, store, tenantId: 'other' }));
  await store.transact('other', tx => assert.equal(tx.getProjection('principal', actor), undefined));
});
