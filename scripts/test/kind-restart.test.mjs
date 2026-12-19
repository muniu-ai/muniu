// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRestart, requireDedicatedCluster } from '../lib/kind-restart.mjs';

const group = prefix => ({ host: [prefix + '1', prefix + '2'], worker: [prefix + '3', prefix + '4'] });
const snapshot = { events: 'a'.repeat(64), projections: 'b'.repeat(64), jobs: 'c'.repeat(64), approvals: 1 };
test('whole-fleet restart must replace every Host and Worker and preserve nonempty facts', () => {
  checkRestart(group('old'), group('new'), snapshot, snapshot);
  for (const changes of [{ host: [] }, { worker: ['old3', 'new4'] }, { worker: ['new1', 'new4'] }])
    assert.throws(() => checkRestart(group('old'), { ...group('new'), ...changes }, snapshot, snapshot));
  for (const key of Object.keys(snapshot))
    assert.throws(() => checkRestart(group('old'), group('new'), snapshot, { ...snapshot, [key]: 'changed' }));
  assert.throws(() => checkRestart(group('old'), group('new'), {}, {}));
});
test('restart refuses a foreign context, label, node or historical cluster', () => {
  const cluster = 'muniu-e63-0123456789ab';
  const input = { cluster, context: 'kind-' + cluster, label: cluster, node: cluster + '-control-plane' };
  requireDedicatedCluster(input);
  for (const key of Object.keys(input))
    assert.throws(() => requireDedicatedCluster({ ...input, [key]: 'other' }));
  const old = 'muniu-industry-verification';
  assert.throws(() => requireDedicatedCluster({ cluster: old, context: 'kind-' + old, label: old, node: old + '-control-plane' }));
});

test('completed Coding proof shares the worker label but must not count as a deployment replica', async () => {
  const { deploymentPodIds } = await import('../lib/kind-restart.mjs');
  const pod = (uid, kind = 'ReplicaSet', phase = 'Running') => ({
    metadata: { uid, ownerReferences: [{ controller: true, kind, name: kind === 'Job' ? 'muniu-production-coding' : 'muniu-worker-rs' }] },
    spec: { nodeName: 'node' }, status: { phase, conditions: [{ type: 'Ready', status: 'True' }] },
  });
  const pair = [pod('one'), pod('two')];
  assert.deepEqual(deploymentPodIds([...pair, pod('proof', 'Job', 'Succeeded')], 'worker', 'node'), ['one', 'two']);
  assert.throws(() => deploymentPodIds([...pair, pod('proof', 'Job')], 'worker', 'node'));
  assert.throws(() => deploymentPodIds([...pair, pod('three')], 'worker', 'node'));
  assert.throws(() => deploymentPodIds([pair[0], pod('failed', 'ReplicaSet', 'Failed')], 'worker', 'node'));
  assert.throws(() => deploymentPodIds(pair, 'host', 'node'));
});
