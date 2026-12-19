// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';

function docker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 10000 }).trim();
}

// Pod deletion may send SIGTERM. The production Worker handles that as an
// interruption, which is a different invariant from loss of a live lease.
export async function crashKindWorker({ cluster, owner, pod }, engine = docker) {
  const node = cluster + '-control-plane';
  const labels = pod.metadata.labels;
  const containers = pod.spec.containers;
  const states = pod.status.containerStatuses;
  const id = /^containerd:\/\/([0-9a-f]{64})$/u.exec(states[0]?.containerID)?.[1];
  if (!/^muniu-[a-z0-9-]+$/u.test(cluster) || pod.spec.nodeName !== node
      || pod.metadata.namespace !== 'muniu-kind' || pod.metadata.deletionTimestamp
      || pod.metadata.name !== owner || !owner.startsWith('muniu-worker-')
      || labels['app.kubernetes.io/instance'] !== 'muniu' || labels['app.kubernetes.io/component'] !== 'worker'
      || containers.length !== 1 || containers[0].name !== 'worker' || containers[0].image !== 'muniu-kind:ci'
      || containers[0].args?.[0] !== 'scripts/enterprise-worker.mjs'
      || states.length !== 1 || states[0].name !== 'worker' || !states[0].state.running || !id) {
    throw new Error('Kind leased worker identity mismatch');
  }
  const actual = await engine(['inspect', '--format', '{{index .Config.Labels "io.x-k8s.kind.cluster"}}', node]);
  if (actual !== cluster) throw new Error('Kind leased worker node mismatch');
  await engine(['exec', node, 'ctr', '-n', 'k8s.io', 'tasks', 'kill', '--signal', 'SIGKILL', id]);
}
