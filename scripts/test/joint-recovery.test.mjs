// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalManifestPayload } from '../industry-delivery-release-gate.mjs';
import { verifyJointRecovery } from '../joint-recovery.mjs';

const at = '2026-09-23T04:00:00.000Z';
const stopped = '2026-09-23T03:00:00.000Z';
const earliest = '2026-09-23T01:00:00.000Z';
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mn-recovery-'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const trusted = { keys: [{ keyId: 'synthetic', algorithm: 'Ed25519', revoked: false, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) }] };
  async function artifact(path, value) {
    const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
    await writeFile(join(root, path), bytes);
    return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
  const artifacts = {};
  for (const name of ['release', 'engineLock', 'pluginLock', 'actionCatalog', 'migrations', 'templates', 'fonts', 'trustedRoots', 'writerIsolation', 'keyRecovery'])
    artifacts[name] = await artifact(name + '.json', { synthetic: true });
  for (const name of ['revocations', 'tombstones', 'identityFreezes'])
    artifacts[name] = await artifact(name + '.json', { schemaVersion: 1, checkpointAt: stopped });
  artifacts.effects = await artifact('effects.json', { schemaVersion: 1, coverageStart: earliest, coverageEnd: stopped, includesActiveAtStart: true, operations: [
    { operationKey: 'finished-after-backup', dispatchedAt: '2026-09-23T02:15:00.000Z', observedAt: '2026-09-23T02:16:00.000Z', state: 'succeeded' },
    { operationKey: 'started-before-backup', dispatchedAt: '2026-09-22T23:00:00.000Z', observedAt: '2026-09-23T01:05:00.000Z', state: 'succeeded' },
  ] });
  artifacts.restoredOperations = await artifact('restored-operations.json', { schemaVersion: 1, operations: [
    { operationKey: 'restored-running', dispatchedAt: '2026-09-23T00:55:00.000Z', state: 'running' },
  ] });
  const object = await artifact('quote.pdf', 'synthetic PDF bytes');
  const manifest = { schemaVersion: 1, kind: 'joint_recovery_checkpoint', checkpointId: 'synthetic-checkpoint', createdAt: at, expiresAt: '2026-09-24T04:00:00.000Z', sourceStoppedAt: stopped,
    databases: { agentOs: { restorePoint: earliest, artifact: await artifact('os.dump', 'synthetic OS dump') }, sales: { restorePoint: '2026-09-23T02:00:00.000Z', artifact: await artifact('sales.dump', 'synthetic Sales dump') } },
    objects: [{ source: { bucket: 'original', key: 'quote', versionId: null }, backup: { bucket: 'backup', key: 'quote-unique', versionId: 'backup-version' }, artifact: object }], artifacts };
  const seal = () => { manifest.signature = { algorithm: 'Ed25519', keyId: 'synthetic', value: sign(null, canonicalManifestPayload(manifest), privateKey).toString('base64') }; };
  seal();
  return { root, trusted, manifest, artifact, seal, cleanup: () => rm(root, { recursive: true, force: true }) };
}
const verify = f => verifyJointRecovery(f.manifest, f.trusted, f.root, { now: Date.parse(at) });

void test('联合清单核对文件并覆盖最早恢复点至停写，已完成但回退丢失的效果仍须核对', async () => {
  const f = await fixture();
  try {
    const result = await verify(f);
    assert.equal(result.status, 'inventory_verified');
    assert.equal(result.productionAdmission, false);
    assert.equal(result.replayAllowed, false);
    assert.deepEqual(result.reconcileOperationKeys, ['finished-after-backup', 'restored-running', 'started-before-backup']);
    assert.equal(result.coverageStart, earliest);
    assert.equal(f.manifest.objects[0].source.versionId, null);
  } finally { await f.cleanup(); }
});

void test('签名漂移、吊销或过期信任不能通过', async () => {
  const f = await fixture();
  try {
    f.manifest.checkpointId = 'tampered';
    await assert.rejects(verify(f), /signature/);
    f.seal(); f.trusted.keys[0].revoked = true;
    await assert.rejects(verify(f), /trust/);
    f.trusted.keys[0].revoked = false;
    await assert.rejects(verifyJointRecovery(f.manifest, f.trusted, f.root, { now: Date.parse('2026-09-25T00:00:00Z') }), /expired/);
  } finally { await f.cleanup(); }
});

void test('对象篡改、缺少恢复证据、目录穿越和符号链接均拒绝', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'quote.pdf'), 'tampered');
    await assert.rejects(verify(f), /artifact/);
    f.manifest.objects[0].artifact = await f.artifact('quote.pdf', 'synthetic PDF bytes');
    delete f.manifest.artifacts.keyRecovery; f.seal();
    await assert.rejects(verify(f), /keyRecovery/);
    f.manifest.artifacts.keyRecovery = await f.artifact('keyRecovery.json', {});
    f.manifest.objects[0].artifact.path = '../outside'; f.seal();
    await assert.rejects(verify(f), /path/);
    await symlink(join(f.root, 'quote.pdf'), join(f.root, 'link.pdf'));
    f.manifest.objects[0].artifact.path = 'link.pdf'; f.seal();
    await assert.rejects(verify(f), /symlink/);
    f.manifest.objects[0].artifact.path = 'quote.pdf';
    f.manifest.objects.push({ ...f.manifest.objects[0], source: { key: 'quote', versionId: null, bucket: 'original' } }); f.seal();
    await assert.rejects(verify(f), /duplicate source object/);
    f.manifest.objects[1] = { ...f.manifest.objects[0], source: { bucket: 'original', key: 'other', versionId: null }, artifact: await f.artifact('other.pdf', 'different bytes') }; f.seal();
    await assert.rejects(verify(f), /conflicting content/);
  } finally { await f.cleanup(); }
});

void test('撤销检查点陈旧、效果证据窗口缺口和缺失在途范围均拒绝', async () => {
  const f = await fixture();
  try {
    f.manifest.artifacts.revocations = await f.artifact('revocations.json', { schemaVersion: 1, checkpointAt: earliest }); f.seal();
    await assert.rejects(verify(f), /revocations/);
    f.manifest.artifacts.revocations = await f.artifact('revocations.json', { schemaVersion: 1, checkpointAt: stopped });
    for (const extra of [{ coverageStart: '2026-09-23T02:00:00.000Z' }, { coverageEnd: '2026-09-23T02:59:00.000Z' }, { includesActiveAtStart: false }]) {
      f.manifest.artifacts.effects = await f.artifact('effects.json', { schemaVersion: 1, coverageStart: earliest, coverageEnd: stopped, includesActiveAtStart: true, operations: [], ...extra }); f.seal();
      await assert.rejects(verify(f), /coverage/);
    }
  } finally { await f.cleanup(); }
});

test('E7.1 丢失原承诺和回执时必须从外部核对，完整复原也不能自动解除隔离', async t => {
  const { reviewRecovery } = await import('../enterprise-recovery-evidence.mjs');
  const f = await fixture();
  t.after(f.cleanup);
  // Move both database recovery points inside the 15-minute boundary.
  f.manifest.databases.agentOs.restorePoint = '2026-09-23T02:45:00.000Z';
  f.manifest.databases.sales.restorePoint = '2026-09-23T02:50:00.000Z';
  const scope = { tenantId: 'synthetic-tenant', connectionId: 'sales' };
  const restored = { ...scope, operationKey: 'restored-running', dispatchedAt: '2026-09-23T00:55:00.000Z' };
  f.manifest.artifacts.restoredOperations = await f.artifact('restored-operations.json', {
    schemaVersion: 1, operations: [{ ...restored, state: 'running' }],
  });
  f.manifest.artifacts.effects = await f.artifact('effect-window.json', { schemaVersion: 1, coverageStart: earliest,
    coverageEnd: stopped, includesActiveAtStart: true, operations: [{ ...scope, operationKey: 'missing-local-commit', receiptSha256: '0'.repeat(64),
      dispatchedAt: '2026-09-23T02:57:00.000Z', observedAt: '2026-09-23T02:58:00.000Z', state: 'succeeded' },
      { ...restored, observedAt: '2026-09-23T02:59:00.000Z', state: 'succeeded', receiptSha256: '1'.repeat(64) }] });
  f.seal();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  f.trusted.keys.push({ keyId: 'exercise', algorithm: 'Ed25519', revoked: false, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) });
  const report = { schemaVersion: 1, kind: 'recovery_exercise', checkpointId: f.manifest.checkpointId,
    checkpointSha256: createHash('sha256').update(canonicalManifestPayload(f.manifest)).digest('hex'),
    isolationStartedAt: stopped, restoreStartedAt: stopped, restoredAt: at, businessVerifiedAt: '2026-09-23T07:00:00.000Z',
    postgresVerified: true, objectStoreVerified: true, keyAccessVerified: true, currentRevocationsVerified: true,
    lostCommittedEvents: 0, forbiddenDispatches: 0, forbiddenExternalWrites: 0, replayedInputs: 0, externalLedgerComplete: true,
    reconciliations: ['missing-local-commit', 'restored-running'].map((operationKey, index) => ({
      operationKey, tenantId: 'synthetic-tenant', connectionId: 'sales', observedAt: '2026-09-23T05:00:00.000Z',
      outcome: 'succeeded', receiptSha256: String(index).repeat(64), operationRestored: true, repeatedWrites: 0,
    })) };
  const run = async (patch = {}) => {
    const body = { ...report, ...patch };
    body.signature = { algorithm: 'Ed25519', keyId: 'exercise', value: sign(null, canonicalManifestPayload(body), privateKey).toString('base64') };
    return reviewRecovery(f.manifest, f.trusted, f.root, body, { now: Date.parse('2026-09-23T08:00:00.000Z') });
  };
  const result = await run();
  assert.equal(result.rpoMinutes, 15); assert.equal(result.rtoMinutes, 240);
  assert.equal(result.replayAllowed, false); assert.equal(result.productionAdmission, false);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-tenant|missing-local-commit|restored-running/);
  for (const changed of [{ tenantId: 'other' }, { connectionId: 'other' }, { receiptSha256: 'e'.repeat(64) }]) {
    await assert.rejects(run({ reconciliations: [{ ...report.reconciliations[0], ...changed }, report.reconciliations[1]] }));
  }
  for (const patch of [
    { reconciliations: report.reconciliations.slice(1) }, { reconciliations: [...report.reconciliations, report.reconciliations[0]] },
    { reconciliations: [{ ...report.reconciliations[0], outcome: 'unknown' }, report.reconciliations[1]] },
    { reconciliations: [{ ...report.reconciliations[0], outcome: 'not_executed' }, report.reconciliations[1]] },
    { reconciliations: [{ ...report.reconciliations[0], repeatedWrites: 1 }, report.reconciliations[1]] },
    { businessVerifiedAt: '2026-09-23T07:00:00.001Z' }, { businessVerifiedAt: at }, { businessVerifiedAt: null },
    { lostCommittedEvents: 1 }, { forbiddenExternalWrites: 1 }, { forbiddenDispatches: 1 }, { replayedInputs: 1 },
    { currentRevocationsVerified: false }, { keyAccessVerified: false }, { objectStoreVerified: false },
    { externalLedgerComplete: false }, { checkpointSha256: 'f'.repeat(64) },
  ]) await assert.rejects(run(patch));
  f.manifest.databases.agentOs.restorePoint = '2026-09-23T02:44:59.999Z'; f.seal();
  await assert.rejects(run({ checkpointSha256: createHash('sha256').update(canonicalManifestPayload(f.manifest)).digest('hex') }), /RPO/u);
});

test('外部账本未知、缺失或作用域冲突时，不能用本地记录推断未执行', async () => {
  const { matchRecoveryReceipt } = await import('../lib/recovery-receipt.mjs');
  const entry = { tenantId: 't', connectionId: 'a', operationKey: 'o', receiptSha256: 'a'.repeat(64), outcome: 'not_executed' };
  const receipt = { ...entry, state: 'failed', noEffectConfirmed: true };
  assert.doesNotThrow(() => matchRecoveryReceipt(entry, receipt));
  for (const other of [undefined, { ...receipt, state: 'unknown' }, { ...receipt, state: 'running' },
    { ...receipt, noEffectConfirmed: false }, { ...receipt, state: 'succeeded' }]) {
    assert.throws(() => matchRecoveryReceipt(entry, other));
  }
  assert.throws(() => matchRecoveryReceipt(entry, receipt, { ...receipt, tenantId: 'other' }));
  assert.throws(() => matchRecoveryReceipt(entry, receipt, { ...receipt, state: 'succeeded' }));
});
