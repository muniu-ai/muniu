// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { EnterpriseIdentityService, EnterprisePermissionService } from '@mn/enterprise-services';
import { FileCas, InMemoryKeyProvider, SqliteStorage } from '@mn/storage';
import { createEnterpriseEventRepository } from '../../apps/host/dist/enterprise-event-repository.js';
import { verifyRestoredBusiness } from '../lib/recovery-write.mjs';

test('恢复后在原主体写入并回读业务事实，保留撤权且不新增主体', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mn-e71-test-'));
  const store = new SqliteStorage({ databaseFile: join(root, 'db.sqlite'), hmacKey: randomBytes(32) });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const repository = createEnterpriseEventRepository({ store, cas: new FileCas({ rootDir: join(root, 'cas') }),
    keyProvider: new InMemoryKeyProvider(randomBytes(32)) });
  const identity = new EnterpriseIdentityService({ repository }), permissions = new EnterprisePermissionService({ repository });
  const actor = { tenantId: 'tenant-a', principalId: 'admin', sessionEpoch: 1 };
  await identity.provision({ tenantId: actor.tenantId, name: '合成企业', issuer: 'https://issuer.test/', maxMembers: 8,
    administrator: { id: 'admin', subject: 'owner', displayName: '管理员' } });
  const { id: workspaceId } = await identity.createWorkspace(actor, 'original', { name: '原主体', mode: 'builtin' });
  const resource = { tenantId: actor.tenantId, workspaceId, objectType: 'receipt', objectId: 'receipt',
    fieldClasses: { amount: 'price' }, approvalFields: ['amount'] };
  await permissions.grantRole(actor, 'grant', { id: 'role', workspaceId, principalId: 'admin', role: 'finance',
    scope: { kind: 'workspace' }, operations: ['read'], fieldClasses: ['public', 'price'],
    expiresAt: new Date(Date.now() + 86400000).toISOString() });
  await permissions.revoke(actor, 'revoke', 'role', 'role', 1);
  const verified = await verifyRestoredBusiness({ identity, permissions, repository }, actor, resource);
  assert.equal(verified.reference.workspaceId, workspaceId);
  assert.equal(verified.reference.objectType, 'customer');
  assert.equal((await identity.listWorkspaces(actor)).length, 1);
  await assert.rejects(permissions.assertAccess(actor, resource, 'read'), { code: 'OBJECT_ACCESS_DENIED' });
});
