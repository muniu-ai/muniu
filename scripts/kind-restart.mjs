// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { checkRestart, requireDedicatedCluster } from './lib/kind-restart.mjs';

assert.equal(process.env.MN_KIND_ISOLATED, '1');
const cluster = process.env.MN_KIND_CLUSTER_NAME;
function run(cmd, ...args) {
  return execFileSync(cmd, args, { timeout: 195000, encoding: 'utf8', maxBuffer: 8388608,
    stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const kube = (...args) => run('kubectl', '--namespace', 'muniu-kind', ...args);
const node = kube('get', 'nodes', '-o', 'jsonpath={.items[*].metadata.name}');
requireDedicatedCluster({ cluster, context: kube('config', 'current-context'), node,
  label: run('docker', 'inspect', '--format', '{{index .Config.Labels "io.x-k8s.kind.cluster"}}', node) });
const components = ['host', 'worker'];
const selector = 'app.kubernetes.io/instance=muniu,app.kubernetes.io/component=';
function fleet() {
  return Object.fromEntries(components.map(component => {
    const pods = JSON.parse(kube('get', 'pods', '-l', selector + component, '-o', 'json')).items;
    assert.equal(pods.length, 2);
    return [component, pods.map(pod => {
      assert.ok(!pod.metadata.deletionTimestamp && pod.spec.nodeName === node
        && pod.status.conditions.some(c => c.type === 'Ready' && c.status === 'True'));
      return pod.metadata.uid;
    })];
  }));
}
function snapshot() {
  const sql = command => kube('exec', 'deployment/muniu-kind-postgres', '--', 'psql', '-U', 'mn', '-d', 'muniu',
    '-AtX', '-v', 'ON_ERROR_STOP=1', '-c', command);
  const result = {};
  for (const [table, columns] of [['events', 'tenant_id,position'], ['projections', 'tenant_id,namespace,projection_key'],
    ['jobs', 'job_id']]) {
    const rows = sql('select to_jsonb(t)::text from mn_v2.' + table + ' t order by ' + columns);
    assert.ok(rows.length > 0);
    result[table] = createHash('sha256').update(rows).digest('hex');
  }
  result.approvals = Number(sql("select count(*) from mn_v2.projections where namespace='approval'"));
  return result;
}
const initial = fleet();
const previous = snapshot();
for (const component of components) {
  kube('scale', 'deployment/muniu-' + component, '--replicas=0');
  kube('wait', '--for=delete', 'pod', '-l', selector + component, '--timeout=150s');
  assert.equal(kube('get', 'pod', '-l', selector + component, '-o', 'name'), '');
}
process.stdout.write('E71_FLEET_OFFLINE\n');
for (const component of components) {
  kube('scale', 'deployment/muniu-' + component, '--replicas=2');
  kube('rollout', 'status', 'deployment/muniu-' + component, '--timeout=180s');
}
checkRestart(initial, fleet(), previous, snapshot());
process.stdout.write('E71_FLEET_RECOVERED\n');
