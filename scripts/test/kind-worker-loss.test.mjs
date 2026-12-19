// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { crashKindWorker } from '../lib/kind-worker-loss.mjs';

const cluster = 'muniu-e63-abcdef', node = cluster + '-control-plane', owner = 'muniu-worker-synthetic';
const id = 'a'.repeat(64);
function target() {
  return {
    cluster, owner,
    pod: {
      metadata: { namespace: 'muniu-kind', name: owner,
        labels: { 'app.kubernetes.io/instance': 'muniu', 'app.kubernetes.io/component': 'worker' } },
      spec: { nodeName: node, containers: [{ name: 'worker', image: 'muniu-kind:ci', args: ['scripts/enterprise-worker.mjs'] }] },
      status: { containerStatuses: [{ name: 'worker', containerID: 'containerd://' + id, state: { running: {} } }] },
    },
  };
}

test('only the exact leased worker in the disposable Kind node receives a hard crash', async () => {
  const calls = [];
  await crashKindWorker(target(), async args => { calls.push(args); return cluster; });
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'inspect');
  assert.deepEqual(calls[1], ['exec', node, 'ctr', '-n', 'k8s.io', 'tasks', 'kill', '--signal', 'SIGKILL', id]);
});

test('reject a foreign, stale or ambiguous target before signaling any process', async () => {
  for (const alter of [
    t => { t.cluster = ''; }, t => { t.owner = 'other'; }, t => { t.pod.metadata.namespace = 'default'; },
    t => { t.pod.metadata.deletionTimestamp = 'pending'; }, t => { t.pod.spec.nodeName = 'foreign'; },
    t => { t.pod.metadata.labels['app.kubernetes.io/component'] = 'host'; },
    t => { t.pod.spec.containers[0].image = 'other'; },
    t => { t.pod.status.containerStatuses[0].containerID = 'containerd://bad'; },
    t => { t.pod.status.containerStatuses[0].state = {}; },
    t => { t.pod.status.containerStatuses.push(t.pod.status.containerStatuses[0]); },
  ]) {
    const input = target(), calls = [];
    alter(input);
    await assert.rejects(crashKindWorker(input, async args => { calls.push(args); return cluster; }));
    assert.equal(calls.length, 0);
  }
  const calls = [];
  await assert.rejects(crashKindWorker(target(), async args => { calls.push(args); return 'foreign'; }));
  assert.deepEqual(calls.map(args => args[0]), ['inspect']);
});
