// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';

export function requireDedicatedCluster({ cluster, context, label, node }) {
  assert.ok(/^muniu-e63-[a-f0-9]{12}$/u.test(cluster) && context === 'kind-' + cluster
    && label === cluster && node === cluster + '-control-plane', 'E71_CLUSTER_MISMATCH');
}

export function checkRestart(before, after, previous, current) {
  const identities = new Set();
  for (const fleet of [before, after]) for (const kind of ['host', 'worker']) {
    assert.equal(fleet[kind].length, 2);
    for (const id of fleet[kind]) {
      assert.ok(typeof id === 'string' && id.length && !identities.has(id), 'E71_POD_NOT_REPLACED');
      identities.add(id);
    }
  }
  for (const key of ['events', 'projections', 'jobs'])
    assert.ok(/^[a-f0-9]{64}$/u.test(previous[key]) && current[key] === previous[key], 'E71_STATE_DRIFT_' + key);
  assert.ok(Number.isSafeInteger(previous.approvals) && previous.approvals > 0 && current.approvals === previous.approvals,
    'E71_APPROVAL_DRIFT');
}

export function deploymentPodIds(pods, component, node) {
  const ids = [];
  for (const pod of pods) {
    const owner = pod.metadata.ownerReferences?.find(ref => ref.controller);
    if (component === 'worker' && owner?.kind === 'Job' && owner.name === 'muniu-production-coding'
        && pod.status.phase === 'Succeeded') continue;
    assert.ok(owner?.kind === 'ReplicaSet' && owner.name.startsWith('muniu-' + component + '-')
      && !pod.metadata.deletionTimestamp && pod.spec.nodeName === node && pod.status.phase === 'Running'
      && pod.status.conditions.some(c => c.type === 'Ready' && c.status === 'True'), 'E71_UNEXPECTED_POD');
    ids.push(pod.metadata.uid);
  }
  assert.equal(ids.length, 2);
  return ids;
}
