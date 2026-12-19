// SPDX-License-Identifier: Apache-2.0
import { appendKernelEvent } from '@mn/kernel';

export async function createKindCodingWorkspace({ kernel, store, tenantId }) {
  if (!/^coding-proof-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(tenantId)) {
    throw new Error('Kind Coding requires a disposable tenant');
  }
  const id = 'fixture-owner';
  await store.transact(tenantId, tx => {
    if (tx.getProjection('principal', id)) throw new Error('Kind Coding owner already exists');
    const now = new Date().toISOString();
    tx.putProjection('principal', id, { id, tenantId, kind: 'human', displayName: id,
      streamVersion: 1, createdAt: now, updatedAt: now });
    appendKernelEvent(tx, { tenantId, aggregateType: 'principal', aggregateId: id, expectedStreamVersion: 0,
      type: 'principal.fixture_registered', actorId: id, generation: 0, correlationId: id, publicPayload: {} });
  });
  return kernel.createWorkspace(tenantId, id, 'workspace', {
    name: '生产 Coding 验证', viewMode: 'business', pluginIds: ['coding'],
  });
}
