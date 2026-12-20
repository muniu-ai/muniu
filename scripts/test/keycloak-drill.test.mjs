// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDrill, requireRunner } from '../lib/keycloak-drill.mjs';

test('Keycloak 只在独立 Linux 运行机使用空闲的本地 Docker', () => {
  const env = { RUNNER_OS: 'Linux', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
  requireRunner(env, '', 'unix:///var/run/docker.sock');
  for (const patch of [{ RUNNER_OS: 'macOS' }, { GITHUB_ACTIONS: '' }, { DOCKER_HOST: 'tcp://other' },
    { RUNNER_ENVIRONMENT: 'self-hosted' }, { DOCKER_CONTEXT: 'other' }]) {
    assert.throws(() => requireRunner({ ...env, ...patch }, '', 'unix:///var/run/docker.sock'));
  }
  assert.throws(() => requireRunner(env, 'busy', 'unix:///var/run/docker.sock'));
  assert.throws(() => requireRunner(env, '', 'tcp://remote'));
});
test('三个独立受众、单个精确回调和一次性测试成员', () => {
  const callback = 'http://localhost:29339/v2/auth/callback';
  const first = createDrill(callback), second = createDrill(callback);
  assert.equal(first.realm.clients.length, 3);
  assert.equal(new Set(first.realm.clients.map(c => c.clientId)).size, 3);
  for (const client of first.realm.clients) {
    assert.deepEqual(client.redirectUris, [callback]);
    assert.ok(client.standardFlowEnabled && !client.directAccessGrantsEnabled && !client.implicitFlowEnabled);
    assert.equal(client.attributes['pkce.code.challenge.method'], 'S256');
  }
  assert.equal(first.realm.users.length, 4);
  assert.equal(new Set(first.realm.users.map(u => u.id)).size, 4);
  assert.notEqual(first.realm.realm, second.realm.realm);
  assert.ok(first.realm.users.every((u, i) => u.credentials[0].value !== second.realm.users[i].credentials[0].value));
  for (const invalid of ['http://other/v2/auth/callback', callback + '?next=x', callback + '/*'])
    assert.throws(() => createDrill(invalid));
});
