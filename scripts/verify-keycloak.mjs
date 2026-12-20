// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { FileCas, InMemoryKeyProvider, SqliteStorage } from '@mn/storage';
import { createEnterpriseHost } from '../apps/host/dist/enterprise-host.js';
import { createEnterpriseEventRepository } from '../apps/host/dist/enterprise-event-repository.js';
import { createDrill, requireRunner } from './lib/keycloak-drill.mjs';
import { waitForFixturePort } from './lib/fixture-network.mjs';

const image = 'quay.io/keycloak/keycloak:26.8.3@sha256:d4b6ba7b426d96b94d4b47d631d6eaa435c86a4857785491522aec92c51bc222';
const origin = 'http://localhost:29339';
const callback = origin + '/v2/auth/callback';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore','pipe','pipe'], timeout: 150000 }).trim();
let stage = 'runner', container, root, browser, server, store;
const owner = randomUUID();
const mark = name => { stage = name; console.log('keycloak-check', name); };
const owned = () => container && docker('inspect', '--format', '{{index .Config.Labels "mn.e71.keycloak"}}', container) === owner;
async function exercise() {
  if (process.platform !== 'linux' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') throw new Error('DEDICATED_RUNNER_REQUIRED');
  requireRunner(process.env, docker('ps', '-q'), docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'));
  root = await mkdtemp(join(tmpdir(), 'mn-keycloak-'));
  const { realm, tenants } = createDrill(callback);
  mark('image');
  docker('pull', image);
  const file = realm.realm + '-realm.json', path = join(root, file);
  // Private parent directory. Keycloak runs as an unprivileged user inside the disposable container.
  await writeFile(path, JSON.stringify(realm), { flag: 'wx', mode: 0o600 });
  await chmod(path, 0o644);
  container = docker('create', '--label', 'mn.e71.keycloak=' + owner,
    '--memory=1536m', '--memory-swap=1536m', '--cpus=2', '--publish', '127.0.0.1::8080',
    '--mount', 'type=bind,source=' + path + ',target=/opt/keycloak/data/import/' + file + ',readonly',
    image, 'start-dev', '--import-realm', '--http-port=8080');
  assert.ok(owned());
  mark('start');
  docker('start', container);
  const endpoint = await waitForFixturePort(() => docker('port', container, '8080/tcp'));
  const issuer = 'http://' + endpoint + '/realms/' + realm.realm;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (docker('inspect', '--format', '{{.State.Running}}', container) !== 'true') throw new Error('SERVER_STOPPED');
    try {
      const metadata = await fetch(issuer + '/.well-known/openid-configuration', { redirect: 'error', signal: AbortSignal.timeout(2500) });
      if (metadata.ok && (await metadata.json()).issuer === issuer) { ready = true; break; }
    } catch { /* Readiness only. No login, token exchange or mutation is retried. */ }
    await delay(1200);
  }
  assert.ok(ready);
  mark('discovery');
  store = new SqliteStorage({ databaseFile: join(root, 'test.sqlite'), hmacKey: randomBytes(32) });
  const repository = createEnterpriseEventRepository({ store, cas: new FileCas({ rootDir: join(root, 'cas') }),
    keyProvider: new InMemoryKeyProvider(randomBytes(32)) });
  const providers = Object.fromEntries(tenants.map((tenant, i) => {
    const { clientId, secret } = realm.clients[i];
    return [tenant, { clientId, issuer, ...(secret ? { clientSecret: async () => secret } : {}) }];
  }));
  server = createEnterpriseHost({ repository, providers, profile: 'development', origin });
  const admin = tenantId => ({ tenantId, principalId: 'owner', sessionEpoch: 1 });
  const workspaces = [];
  for (const [i, tenantId] of tenants.entries()) {
    await server.identity.provision({ tenantId, name: '合成企业 ' + i, issuer, maxMembers: 10,
      administrator: { id: 'owner', subject: realm.users[i].id, displayName: '合成管理员' } });
    workspaces.push(await server.identity.createWorkspace(admin(tenantId), 'ws', { name: '验收主体 ' + i,
      mode: tenantId === 'sales' ? 'sales' : 'builtin' }));
  }
  const member = { tenantId: 'builtin', principalId: 'member', sessionEpoch: 1 };
  const invitation = await server.identity.invite(admin('builtin'), 'invite', { id: 'member', subject: realm.users[3].id,
    displayName: '受限成员', organizationAdmin: false });
  await server.identity.acceptInvitation(member, 'accept', 'member', 1, invitation.token);
  await server.listen({ host: '127.0.0.1', port: 29339 });
  mark('browser');
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', chromiumSandbox: true, headless: true });
  const session = origin + '/v2/auth/session';
  async function login(index, person, granted, work) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const tenant = tenants[index];
      mark('authorize-' + tenant);
      await page.goto(origin + '/v2/auth/login?organizationId=' + tenant + '&returnTo=%2Fv2%2Fauth%2Fsession');
      const request = new URL(page.url());
      assert.equal(request.origin, new URL(issuer).origin);
      for (const [key, value] of Object.entries({ client_id: providers[tenant].clientId, response_type: 'code',
        redirect_uri: callback, code_challenge_method: 'S256' })) assert.equal(request.searchParams.get(key), value);
      for (const key of ['state', 'nonce', 'code_challenge']) assert.ok(request.searchParams.get(key));
      mark('form');
      await page.locator('#username').fill(person.username);
      await page.locator('#password').fill(person.credentials[0].value);
      const response = page.waitForResponse(r => r.url().startsWith(callback + '?'));
      await page.locator('#kc-login').click();
      const returned = await response;
      mark('exchange');
      if (!granted) {
        assert.equal(returned.status(), 401);
        assert.equal((await context.request.get(session)).status(), 401);
        return;
      }
      assert.equal(returned.status(), 303);
      const cookie = (await context.cookies(origin)).find(c => c.name === 'mn-enterprise-dev-session');
      assert.ok(cookie?.httpOnly && cookie.sameSite === 'Lax');
      const current = await context.request.get(session);
      assert.equal(current.status(), 200);
      const view = (await current.json()).data;
      assert.equal(view.tenantId, tenant);
      assert.equal(view.principalId, person === realm.users[3] ? 'member' : 'owner');
      const rows = (await (await context.request.get(origin + '/v2/workspaces')).json()).data;
      assert.deepEqual(rows.map(row => row.id), [workspaces[index].id]);
      assert.equal((await context.request.get(returned.url(), { maxRedirects: 0 })).status(), 401);
      await work(context, view);
    } finally { await context.close(); }
  }
  for (const [index, tenant] of tenants.entries()) {
    await login(index, realm.users[index], true, async (context, view) => {
      assert.equal(view.organizationAdmin, true);
      mark('logout-' + tenant);
      const logout = await context.request.post(origin + '/v2/auth/logout', { headers: { Origin: origin, 'X-CSRF-Token': view.csrfToken } });
      assert.equal(logout.status(), 204);
      assert.equal((await context.request.get(session)).status(), 401);
    });
  }
  await login(1, realm.users[0], false);
  mark('unmapped-denied');
  await login(0, realm.users[3], true, async (context, view) => {
    assert.equal(view.organizationAdmin, false);
    mark('revoke');
    await server.identity.commandMember(admin('builtin'), 'disable', 'member', 2, { type: 'disable' });
    for (const url of [session, origin + '/v2/workspaces']) {
      const denied = await context.request.get(url);
      assert.equal(denied.status(), 403);
      assert.equal((await denied.json()).code, 'MEMBER_UNAVAILABLE');
    }
  });
  await login(2, realm.users[2], true, async context => {
    await server.identity.commandMember(admin('isolation'), 'rebind', 'owner', 1, { type: 'rebind', subject: randomUUID() });
    assert.equal((await context.request.get(session)).status(), 401);
  });
  mark('rebind-denied');
}

try {
  await exercise();
} catch (error) {
  const line = error.stack?.match(/verify-keycloak\.mjs:(\d+):/u)?.[1] ?? '0';
  const reason = ['ERR_ASSERTION', 'ECONNREFUSED', 'ENOENT', 'ERR_MODULE_NOT_FOUND'].includes(error.code) ? error.code
    : error.name === 'TimeoutError' ? 'TIMEOUT' : 'FAILED';
  console.error('keycloak-failed', stage, line, reason);
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
    await server?.close();
    await store?.close();
  } finally {
    try {
      if (container) {
        assert.ok(owned());
        docker('rm', '-fv', container);
        assert.equal(docker('ps', '-aq', '--filter', 'label=mn.e71.keycloak=' + owner), '');
      }
    } finally { if (root) await rm(root, { recursive: true, force: true }); }
  }
}
if (!process.exitCode) console.log('Keycloak OIDC passed: 3 tenants, PKCE, audience isolation, callback reuse denied, logout, disable, rebind, cleanup');
