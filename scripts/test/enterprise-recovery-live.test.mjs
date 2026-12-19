// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { recoveryWindow, requireIsolatedRunner } from '../lib/enterprise-recovery-live.mjs';

const start = 1700000000000;
const points = { postgres: start, cas: start + 100, kms: start + 200 };
const stopped = start + 900000;
test('DR duration includes oldest dependency, receipt reconciliation and a business write', () => {
  const proof = { points, stopped, reconciled: stopped + 1000, businessVerified: stopped + 14400000 };
  assert.deepEqual(recoveryWindow(proof), { rpoMs: 900000, rtoMs: 14400000 });
  for (const extra of [{ points: { ...points, kms: start - 1 } }, { points: { ...points, cas: stopped + 1 } },
    { points: { postgres: start } }, { businessVerified: proof.businessVerified + 1 }, { reconciled: stopped - 1 },
    { reconciled: proof.businessVerified + 1 }, { businessVerified: null }]) {
    assert.throws(() => recoveryWindow({ ...proof, ...extra }));
  }
});
test('live restore rejects a local Docker context and any occupied runner', () => {
  const env = { RUNNER_OS: 'Linux', GITHUB_ACTIONS: 'true', MN_KIND_ISOLATED: '1',
    MN_KIND_CLUSTER_NAME: 'muniu-e63-0123456789ab', MN_KIND_ENGINE: '/usr/bin/docker' };
  assert.doesNotThrow(() => requireIsolatedRunner(env, ''));
  for (const patch of [{ DOCKER_HOST: 'tcp://other' }, { RUNNER_OS: 'macOS' }, { MN_KIND_ISOLATED: '0' },
    { GITHUB_ACTIONS: 'false' }, { MN_KIND_CLUSTER_NAME: 'other' }, { DOCKER_CONTEXT: 'external' }])
    assert.throws(() => requireIsolatedRunner({ ...env, ...patch }, ''));
  assert.throws(() => requireIsolatedRunner(env, 'running-id'));
});
