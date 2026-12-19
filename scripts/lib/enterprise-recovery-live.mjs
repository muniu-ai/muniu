// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SigV4S3Client } from './s3-client.mjs';
import { VaultTransitKeyProvider } from './enterprise-secrets.mjs';
import { waitForFixturePort } from './fixture-network.mjs';

export function recoveryWindow({ points, stopped, reconciled, businessVerified }) {
  const times = ['postgres', 'cas', 'kms'].map(key => points[key]);
  assert.ok([...times, stopped, reconciled, businessVerified].every(Number.isSafeInteger));
  assert.ok(Math.max(...times) <= stopped && stopped <= reconciled && reconciled <= businessVerified);
  const rpoMs = stopped - Math.min(...times), rtoMs = businessVerified - stopped;
  assert.ok(rpoMs <= 900000 && rtoMs <= 14400000, 'E71_RECOVERY_OVER_TARGET');
  return { rpoMs, rtoMs };
}

export function requireIsolatedRunner(env, occupied) {
  assert.ok(env.RUNNER_OS === 'Linux' && env.GITHUB_ACTIONS === 'true' && env.MN_KIND_ISOLATED === '1'
    && /^muniu-e63-[a-f0-9]{12}$/u.test(env.MN_KIND_CLUSTER_NAME)
    && env.MN_KIND_ENGINE?.startsWith('/') && !env.DOCKER_CONTEXT && !env.DOCKER_HOST && !occupied,
  'E71_DEDICATED_RUNNER_REQUIRED');
}

async function ready(check) {
  for (let i = 0; i < 60; i++) {
    try { if (await check()) return; } catch { /* Only startup readiness is polled. */ }
    await delay(500);
  }
  throw new Error('E71_DEPENDENCY_NOT_READY');
}

export function isolatedDependencies() {
  const env = process.env;
  requireIsolatedRunner(env, '');
  assert.equal(process.platform, 'linux');
  const run = (args, { input, secrets = {} } = {}) => execFileSync(env.MN_KIND_ENGINE, args, {
    env: { ...env, ...secrets }, timeout: 90000, maxBuffer: 32 * 1024 * 1024,
    input, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const docker = (...args) => run(args).toString().trim();
  assert.ok(['unix:///var/run/docker.sock', 'unix:///run/docker.sock'].includes(
    docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')));
  requireIsolatedRunner(env, docker('ps', '-q'));
  const label = 'mn.e71.run=' + randomBytes(16).toString('hex');
  const image = 'mn-minio-fixture:2025-04';
  const vaultImage = 'hashicorp/vault:1.21.4@sha256:4e33b126a59c0c333b76fb4e894722462659a6bec7c48c9ee8cea56fccfd2569';
  const bucket = 'mn-recovery';
  const fresh = () => randomBytes(24).toString('hex');
  const scope = ['--filter', 'label=' + label, '-q'];
  function remove(id) {
    assert.match(id, /^[a-f0-9]{64}$/u);
    assert.equal(docker('inspect', '--format', '{{index .Config.Labels "mn.e71.run"}}', id), label.split('=')[1]);
    docker('rm', '-fv', id);
  }
  function volume() {
    return docker('volume', 'create', '--label', label, 'mn-e71-' + fresh());
  }
  async function start(memory, port, secrets, args) {
    const id = run(['run', '--detach', '--pull=never', '--label', label, '--cpus=1', '--memory=' + memory,
      '--memory-swap=' + memory, '-p', '127.0.0.1::' + port, ...Object.keys(secrets).flatMap(k => ['-e', k]), ...args],
    { secrets }).toString().trim();
    assert.match(id, /^[a-f0-9]{64}$/u);
    const address = await waitForFixturePort(() => docker('port', id, port + '/tcp'));
    return { id, address };
  }
  async function postgres() {
    const password = fresh();
    const { id, address } = await start('512m', 5432, { POSTGRES_PASSWORD: password, POSTGRES_DB: 'recovery' },
      ['postgres:16-alpine', '-c', 'shared_buffers=32MB']);
    await ready(() => docker('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres').includes('accepting connections'));
    return { id, url: 'postgresql://postgres:' + password + '@' + address + '/recovery',
      dump: () => run(['exec', id, 'pg_dump', '-U', 'postgres', '-Fc', 'recovery']),
      restore: input => run(['exec', '-i', id, 'pg_restore', '--exit-on-error', '--single-transaction',
        '--no-owner', '--no-privileges', '-U', 'postgres', '-d', 'recovery'], { input }) };
  }
  async function objects() {
    const user = fresh().slice(0, 16), password = fresh();
    const { id, address } = await start('640m', 9000, { MINIO_ROOT_USER: user, MINIO_ROOT_PASSWORD: password,
      GOMEMLIMIT: '400MiB', GOMAXPROCS: '1' }, [image, 'server', '/data']);
    await ready(async () => {
      const res = await fetch('http://' + address + '/minio/health/ready', { signal: AbortSignal.timeout(1800) });
      await res.body?.cancel();
      return res.ok;
    });
    run(['exec', '-e', 'MC_HOST_recovery', id, 'mc', 'mb', 'recovery/' + bucket],
      { secrets: { MC_HOST_recovery: 'http://' + user + ':' + password + '@127.0.0.1:9000' } });
    const client = new SigV4S3Client({ endpoint: 'http://' + address, region: 'us-east-1',
      accessKeyId: user, secretAccessKey: password });
    assert.ok(await client.probe(bucket));
    return { id, client, bucket };
  }
  function copyStorage(source) {
    const target = volume();
    docker('run', '--rm', '--label', label, '--network=none', '--memory=96m', '--memory-swap=96m',
      '--volume', source + ':/from:ro', '--volume', target + ':/to', '--entrypoint', '/bin/sh', image,
      '-ec', 'cp -a /from/. /to/');
    return target;
  }
  async function vault(backup) {
    const data = backup ? copyStorage(backup.volume) : volume();
    const config = { storage: { file: { path: '/vault/file' } }, disable_mlock: true,
      listener: { tcp: { address: '0.0.0.0:8200', tls_disable: true } } };
    const { id, address } = await start('512m', 8200, { VAULT_LOCAL_CONFIG: JSON.stringify(config),
      GOMEMLIMIT: '330MiB', GOMAXPROCS: '1' }, ['--volume', data + ':/vault/file', vaultImage, 'server']);
    const url = 'http://' + address;
    const api = async (path, body, token) => {
      const res = await fetch(url + '/v1/' + path, { method: body ? 'PUT' : 'GET',
        headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Vault-Token': token } : {}) },
        redirect: 'error', signal: AbortSignal.timeout(4000), body: body ? JSON.stringify(body) : undefined });
      assert.ok(res.ok, 'E71_VAULT_REQUEST');
      return res.status === 204 ? null : res.json();
    };
    await ready(async () => (await api('sys/init')).initialized === Boolean(backup));
    const material = backup?.material ?? await api('sys/init', { secret_shares: 1, secret_threshold: 1 });
    const provider = new VaultTransitKeyProvider({ address: url, token: material.root_token, individuallyRevocable: true });
    const unseal = async () => {
      assert.equal((await api('sys/unseal', { key: material.keys[0] })).sealed, false);
      if (!backup) await api('sys/mounts/transit', { type: 'transit' }, material.root_token);
      assert.ok(await provider.probe());
    };
    const snapshot = () => {
      docker('stop', '-t', '12', id);
      return { volume: copyStorage(data), material };
    };
    return { id, provider, unseal, snapshot };
  }
  function cleanup() {
    for (const id of docker('ps', '-a', '--no-trunc', ...scope).split('\n').filter(Boolean)) remove(id);
    for (const name of docker('volume', 'ls', ...scope).split('\n').filter(Boolean)) {
      assert.match(name, /^mn-e71-[a-f0-9]{48}$/u);
      docker('volume', 'rm', name);
    }
    assert.equal(docker('ps', '-a', ...scope), '');
    assert.equal(docker('volume', 'ls', ...scope), '');
  }
  return { postgres, objects, vault, remove, cleanup };
}
