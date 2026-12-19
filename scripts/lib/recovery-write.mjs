// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { EnterpriseBusinessService } from '../../apps/host/dist/enterprise-business.js';

// Invoked only for a fresh, isolated exercise after the current revocations are applied.
export async function verifyRestoredBusiness(runtime, actor, resource) {
  const { workspaceId } = resource;
  const { identity, permissions, repository } = runtime;
  const workspaces = await identity.listWorkspaces(actor);
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].id, workspaceId);
  await assert.rejects(permissions.assertAccess(actor, resource, 'read'), { code: 'OBJECT_ACCESS_DENIED' });
  const id = 'drill-sales';
  const invited = await identity.invite(actor, 'invite-sales', { id, subject: id, displayName: id, organizationAdmin: false });
  const writer = { tenantId: actor.tenantId, principalId: id, sessionEpoch: 1 };
  await identity.acceptInvitation(writer, 'accept-sales', id, 1, invited.token);
  await permissions.grantRole(actor, 'grant-sales', { id: 'drill-own', workspaceId, principalId: id,
    role: 'sales', fieldClasses: ['public', 'price', 'contact'], scope: { kind: 'owned' },
    operations: ['read', 'draft', 'write'], expiresAt: new Date(Date.now() + 3600000).toISOString() });
  const service = new EnterpriseBusinessService({ repository });
  const request = { actor: writer, actorKind: 'human', workspaceId, idempotencyKey: 'post-restore',
    command: { type: 'customer.create', id: 'new-customer', name: '合成复验客户' } };
  const created = await service.execute(request);
  assert.equal(created.reference.streamVersion, 1);
  assert.deepEqual(await service.execute(request), created);
  const fetched = await service.get(writer, workspaceId, 'customer', request.command.id);
  assert.deepEqual(fetched, created);
  await assert.rejects(permissions.assertAccess(actor, resource, 'read'), { code: 'OBJECT_ACCESS_DENIED' });
  return fetched;
}
