// SPDX-License-Identifier: Apache-2.0
// Disposable integration exercise only. Never point these operations at a supplied database.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { EnterpriseIdentityService, EnterprisePermissionService } from '@mn/enterprise-services';
import { DEFAULT_PROJECTION_JOURNAL_NAMESPACES, S3Cas } from '@mn/storage';
import { createEnterpriseEventRepository } from '../apps/host/dist/enterprise-event-repository.js';
import { canonicalManifestPayload, verifyReleaseSignature } from './industry-delivery-release-gate.mjs';
import { createPostgresPool } from './lib/postgres-pool.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { exerciseWecom } from './lib/wecom-drill.mjs';
import { PostgresWorkerStore } from './lib/postgres-worker-store.mjs';
import { PostgresKernelStore } from './lib/postgres-kernel-store.mjs';
import { verifyRestoredBusiness } from './lib/recovery-write.mjs';
import { matchRecoveryReceipt } from './lib/recovery-receipt.mjs';
import { isolatedDependencies, recoveryWindow } from './lib/enterprise-recovery-live.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const prefix = 'enterprise-v1/recovery/';
const actor = { tenantId: 'tenant-a', principalId: 'admin', sessionEpoch: 1 };
const journalTenant = 'recovery-journal';
const externalScope = { tenantId: journalTenant, connectionId: 'builtin-archive' };
const mark = id => process.stdout.write('E71_' + id + '\n');
let stage = 'BEGIN';
function step(id) { stage = id; mark(id); }

function services(pool, objects, kms, hmacKey) {
  const cas = new S3Cas({ ...objects, namespace: 'enterprise-v1', prefix });
  const common = { cas, keyProvider: kms.provider, namespaces: DEFAULT_PROJECTION_JOURNAL_NAMESPACES };
  const store = new PostgresKernelStore({ pool, hmacKey, namespace: 'mn_enterprise_v1', projectionJournal: common });
  const repository = createEnterpriseEventRepository({ ...common, store });
  return { store, repository, identity: new EnterpriseIdentityService({ repository }),
    permissions: new EnterprisePermissionService({ repository }) };
}

async function seed(s) {
  await s.store.initialize();
  await s.identity.provision({ tenantId: actor.tenantId, name: '合成恢复企业', issuer: 'https://issuer.test/',
    maxMembers: 8, administrator: { id: actor.principalId, subject: 'synthetic-subject', displayName: '合成管理员' } });
  const ws = await s.identity.createWorkspace(actor, 'original', { name: '验证主体', mode: 'builtin' });
  await s.permissions.grantRole(actor, 'grant', { id: 'role', workspaceId: ws.id, principalId: actor.principalId,
    role: 'finance', scope: { kind: 'workspace' }, operations: ['read', 'business_approve'],
    fieldClasses: ['public', 'price'], expiresAt: new Date(Date.now() + 86400000).toISOString() });
  const resource = { tenantId: actor.tenantId, workspaceId: ws.id, objectType: 'receipt', objectId: 'receipt',
    fieldClasses: { amount: 'price', cost: 'cost' }, approvalFields: ['amount'] };
  assert.deepEqual(await s.permissions.filterFields(actor, resource, { amount: 100, cost: 50 }), { amount: 100 });
  await assert.rejects(s.permissions.assertAccess(actor, { ...resource, tenantId: 'tenant-b' }, 'read'), { code: 'OBJECT_ACCESS_DENIED' });
  return resource;
}
async function record(store, id, data) {
  await store.transact(journalTenant, tx => {
    assert.equal(tx.getProjection('recovery.fact', id), undefined);
    tx.putProjection('recovery.fact', id, { id, streamVersion: 1, ...data });
    tx.appendEvent({ tenantId: journalTenant, aggregateType: 'recovery.fact', aggregateId: id,
      expectedStreamVersion: 0, type: 'recovery.fact.created', generation: 1, correlationId: id,
      actorId: 'recovery-operator', publicPayload: {} });
  });
}
function read(store, id) {
  return store.transact(journalTenant, tx => tx.getProjection('recovery.fact', id));
}
async function copyObjects(objects) {
  const backup = [];
  for (const { key } of await objects.client.listObjects({ bucket: objects.bucket, prefix })) {
    const bytes = await objects.client.getObject({ bucket: objects.bucket, key });
    assert.equal(key, prefix + 'sha256/' + hash(bytes));
    backup.push({ key, bytes });
  }
  assert.ok(backup.length > 0);
  return backup;
}

async function exercise(lab, audit) {
  const hmacKey = randomBytes(32);
  const pools = new Set();
  function connect(url) {
    const pool = createPostgresPool({ connectionString: url, max: 2 });
    pools.add(pool);
    return pool;
  }
  async function close(pool) { await pool.end(); pools.delete(pool); }
  try {
    step('SOURCE_PG');
    const pgSource = await lab.postgres();
    const source = connect(pgSource.url);
    step('SOURCE_CAS');
    const casSource = await lab.objects();
    step('SOURCE_KMS');
    const kmsSource = await lab.vault();
    await kmsSource.unseal();
    step('SEED');
    const service = services(source, casSource, kmsSource, hmacKey);
    const resource = await seed(service);
    step('CONNECTORS');
    const connectorPools = [];
    const channel = await exerciseWecom({
      create() {
        const pool = connect(pgSource.url);
        connectorPools.push(pool);
        const cas = new S3Cas({ ...casSource, namespace: 'enterprise-v1', prefix });
        const keyProvider = kmsSource.provider;
        const projectionJournal = { cas, keyProvider, namespaces: DEFAULT_PROJECTION_JOURNAL_NAMESPACES };
        const options = { pool, hmacKey, namespace: 'mn_enterprise_v1', projectionJournal };
        return { store: new PostgresKernelStore(options), jobs: new PostgresWorkerStore(options), cas, keyProvider };
      },
      now: () => new Date().toISOString(),
      advance: () => delay(31000),
    });
    for (const pool of connectorPools) await close(pool);
    assert.deepEqual(channel, { connections: 2, heartbeats: 2, accepted: 1, quarantined: 1, syntheticChannel: true });
    mark('CONNECTOR_FAILOVER');
    const snapshot = await service.repository.readSnapshot(actor.tenantId);
    const facts = { task: { generation: 2 }, approval: { decision: 'approved', version: 4 },
      budget: { reservedMinor: 1200 }, source: { cursor: 9 }, inbox: { status: 'pending' } };
    for (const [id, value] of Object.entries(facts)) await record(service.store, id, value);
    const refs = async pool => (await pool.query('select namespace,projection_key,value_json from mn_enterprise_v1.projections where tenant_id=$1 order by namespace,projection_key', [journalTenant])).rows;
    const initial = await refs(source);
    assert.equal(initial.length, Object.keys(facts).length);
    step('CHECKPOINT');
    const points = { postgres: Date.now() };
    const dump = pgSource.dump();
    points.cas = Date.now();
    const versions = await copyObjects(casSource);
    points.kms = Date.now();
    const backup = kmsSource.snapshot();
    // Restart Vault from the checkpoint for the source's final writing window.
    lab.remove(kmsSource.id);
    const laterKms = await lab.vault(backup);
    await laterKms.unseal();
    const later = services(source, casSource, laterKms, hmacKey);
    step('WINDOW');
    const operationKey = randomUUID();
    const commitment = { ...externalScope, operationKey, sourceId: 'original-source' };
    await record(later.store, 'commitment', commitment);
    const keys = generateKeyPairSync('ed25519');
    const bytes = randomBytes(256);
    const receipt = { ...commitment, state: 'succeeded', receiptSha256: hash(bytes) };
    await writeFile(join(audit, 'archive'), bytes, { flag: 'wx', mode: 0o600 });
    await record(later.store, 'receipt', receipt);
    assert.equal((await read(later.store, 'receipt')).operationKey, operationKey);
    await later.permissions.revoke(actor, 'revocation', 'role', 'role', 1);
    await assert.rejects(later.permissions.assertAccess(actor, resource, 'read'), { code: 'OBJECT_ACCESS_DENIED' });
    await close(source);
    const stopped = Date.now();
    const ledger = { ...receipt, points, stopped, revokedRole: 'role', revokedVersion: 2, coverageStart: points.postgres };
    ledger.signature = { algorithm: 'Ed25519', keyId: 'external-audit',
      value: sign(null, canonicalManifestPayload(ledger), keys.privateKey).toString('base64') };
    await writeFile(join(audit, 'ledger'), JSON.stringify(ledger), { flag: 'wx', mode: 0o600 });
    for (const id of [pgSource.id, casSource.id, laterKms.id]) lab.remove(id);
    step('RESTORE_PG');
    const pgTarget = await lab.postgres();
    const admin = connect(pgTarget.url);
    const runtimePassword = randomBytes(24).toString('hex');
    await admin.query('revoke connect on database recovery from public');
    await admin.query("create role recovery_client login password '" + runtimePassword + "'");
    const runtimeUrl = new URL(pgTarget.url);
    runtimeUrl.username = 'recovery_client'; runtimeUrl.password = runtimePassword;
    async function assertOffline() {
      const client = new pg.Client({ connectionString: runtimeUrl.href, connectionTimeoutMillis: 2500 });
      try { await assert.rejects(client.connect(), { code: '42501' }); } finally { await client.end(); }
    }
    await assertOffline();
    pgTarget.restore(dump);
    await assertOffline();
    step('RESTORE_STORES');
    const casTarget = await lab.objects(), kmsTarget = await lab.vault(backup);
    const fresh = pool => services(pool, casTarget, kmsTarget, hmacKey);
    const getIdentity = () => fresh(admin).repository.readSnapshot(actor.tenantId);
    // A restored database without objects cannot serve even the protected identity.
    await assert.rejects(getIdentity());
    await assertOffline();
    mark('CAS_BLOCKED');
    for (const { key, bytes: body } of versions) {
      const input = { bucket: casTarget.bucket, key, body, ifNoneMatch: '*',
        checksumSha256: createHash('sha256').update(body).digest('base64') };
      assert.equal(await casTarget.client.putObject(input), true);
      assert.equal(hash(await casTarget.client.getObject(input)), hash(body));
    }
    // Vault is sealed. No raw key or unprotected substitute may be used.
    await assert.rejects(getIdentity());
    await assertOffline();
    mark('KMS_BLOCKED');
    await kmsTarget.unseal();
    step('REBUILD');
    assert.deepEqual(await getIdentity(), snapshot);
    const target = fresh(admin);
    assert.equal(await read(target.store, 'commitment'), undefined);
    assert.equal(await read(target.store, 'receipt'), undefined);
    assert.equal((await admin.query('delete from mn_enterprise_v1.projections where tenant_id=$1', [journalTenant])).rowCount, initial.length);
    assert.equal((await refs(admin)).length, 0);
    await target.store.rebuildJournalProjections(journalTenant);
    assert.deepEqual(await refs(admin), initial);
    const recoveredMessages = await target.store.transact('connector-a', tx => tx.listProjections('wecom.message'));
    assert.equal(recoveredMessages.length, 1);
    assert.ok(recoveredMessages[0].status === 'needs_scope' && recoveredMessages[0].message === 'SYNTHETIC_PRIVATE_INBOUND');
    assert.equal((await target.store.transact('connector-b', tx => tx.listProjections('wecom.message'))).length, 0);
    const removed = await target.store.transact('connector-a', tx => tx.listProjections('wecom.quarantine'));
    assert.equal(removed.length, 1);
    assert.ok(!JSON.stringify(removed).includes('UNVERIFIED_SENDER_PAYLOAD'));
    assert.equal((await target.store.transact('connector-b', tx => tx.listProjections('wecom.quarantine'))).length, 0);
    mark('CONNECTOR_RESTORED');
    for (const [id, value] of Object.entries(facts)) assert.deepEqual(await read(target.store, id), { id, streamVersion: 1, ...value });
    await assertOffline();
    step('RECONCILE');
    const confirmed = JSON.parse(await readFile(join(audit, 'ledger'), 'utf8'));
    verifyReleaseSignature(confirmed, keys.publicKey);
    assert.deepEqual(confirmed.points, points);
    assert.equal(confirmed.stopped, stopped);
    assert.equal(confirmed.coverageStart, Math.min(...Object.values(points)));
    assert.equal(confirmed.receiptSha256, hash(await readFile(join(audit, 'archive'))));
    const recovery = { ...externalScope, operationKey: confirmed.operationKey,
      sourceId: confirmed.sourceId, receiptSha256: confirmed.receiptSha256, outcome: 'succeeded' };
    assert.throws(() => matchRecoveryReceipt(recovery, undefined));
    assert.throws(() => matchRecoveryReceipt(recovery, { ...confirmed, state: 'unknown' }));
    assert.throws(() => matchRecoveryReceipt({ ...recovery, tenantId: 'foreign' }, confirmed));
    await assertOffline();
    matchRecoveryReceipt(recovery, confirmed);
    const roleVersion = async () => (await fresh(admin).permissions.configuration(actor, resource.workspaceId)).roles[0].streamVersion;
    assert.ok(await roleVersion() < confirmed.revokedVersion);
    await assertOffline();
    await target.permissions.revoke(actor, 'recovery-revocation', 'role', confirmed.revokedRole, 1);
    assert.equal(await roleVersion(), confirmed.revokedVersion);
    await assert.rejects(fresh(admin).permissions.assertAccess(actor, resource, 'read'), { code: 'OBJECT_ACCESS_DENIED' });
    await record(target.store, 'commitment', { ...externalScope, operationKey: confirmed.operationKey, sourceId: confirmed.sourceId });
    await record(target.store, 'receipt', recovery);
    const recoveredCommitment = await read(fresh(admin).store, 'commitment');
    assert.equal(recoveredCommitment.operationKey, operationKey);
    assert.equal(recoveredCommitment.sourceId, commitment.sourceId);
    assert.equal((await read(fresh(admin).store, 'receipt')).operationKey, operationKey);
    await assertOffline();
    const reconciled = Date.now();
    step('VERIFY_WRITES');
    // Ephemeral single-tenant instance only. The production admission gate is never changed.
    await admin.query('grant usage on schema mn_enterprise_v1 to recovery_client');
    await admin.query('grant select,insert,update,delete on all tables in schema mn_enterprise_v1 to recovery_client');
    await admin.query('grant usage,select on all sequences in schema mn_enterprise_v1 to recovery_client');
    await admin.query('grant connect on database recovery to recovery_client');
    const runtime = fresh(connect(runtimeUrl.href));
    const next = await verifyRestoredBusiness(runtime, actor, resource);
    assert.equal(next.reference.workspaceId, resource.workspaceId);
    await assert.rejects(runtime.permissions.assertAccess(actor, resource, 'read'), { code: 'OBJECT_ACCESS_DENIED' });
    const existing = await read(runtime.store, 'receipt');
    assert.deepEqual(existing, { id: 'receipt', streamVersion: 1, ...recovery });
    assert.equal(hash(await readFile(join(audit, 'archive'))), existing.receiptSha256);
    const measured = recoveryWindow({ points, stopped, reconciled, businessVerified: Date.now() });
    const recoveryId = hash(Buffer.from(confirmed.operationKey));
    return { ...measured, recoveryId, channel, objectCount: versions.length, restoredFacts: initial.length };
  } finally { for (const pool of pools) await pool.end(); }
}

const lab = isolatedDependencies();
const directory = await mkdtemp(join(tmpdir(), 'mn-e71-external-'));
let measured;
try {
  measured = await exercise(lab, directory);
} catch (error) {
  const where = error.stack?.match(/enterprise-recovery-live\.mjs:(\d+):/u)?.[1] ?? '0';
  const reason = ['E71_VAULT_REQUEST', 'E71_DEPENDENCY_NOT_READY', 'E71_RECOVERY_OVER_TARGET'].includes(error.message)
    ? error.message : ['ERR_ASSERTION', 'WORKSPACE_LIMIT_EXCEEDED', 'OBJECT_ACCESS_DENIED', 'PROTECTED_CONTENT_UNAVAILABLE', '42501', 'ECONNREFUSED', '42P01', '23505'].includes(error.code) ? error.code : 'CHECK_FAILED';
  const connectorLine = error.stack?.match(/wecom-drill\.mjs:(\d+):/u)?.[1];
  if (connectorLine) process.stderr.write('E71_FAILURE CONNECTORS ' + connectorLine + ' ' + reason + '\n');
  const sourceLine = error.stack?.match(/recovery-write\.mjs:(\d+):/u)?.[1];
  if (sourceLine) process.stderr.write('E71_FAILURE BUSINESS ' + sourceLine + ' ' + reason + '\n');
  process.stderr.write('E71_FAILURE ' + stage + ' ' + where + ' ' + reason + '\n');
  process.exitCode = 1;
} finally {
  await rm(directory, { recursive: true, force: true });
  lab.cleanup();
}
if (measured) process.stdout.write(JSON.stringify({ jointRecovery: 'builtin', ...measured, cleaned: true }) + '\n');
