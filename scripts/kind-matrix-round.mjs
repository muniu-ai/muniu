// SPDX-License-Identifier: Apache-2.0
// Only the authenticated, disposable Kind runner starts this program in its Host Pod.
import assert from 'node:assert/strict';
import { S3Cas, DEFAULT_PROJECTION_JOURNAL_NAMESPACES } from '@mn/storage';
import { createPostgresPool } from './lib/postgres-pool.mjs';
import { PostgresKernelStore } from './lib/postgres-kernel-store.mjs';
import { SigV4S3Client } from './lib/s3-client.mjs';
import { VaultTransitKeyProvider } from './lib/enterprise-secrets.mjs';
import { inspectRound, seedRound } from './lib/enterprise-restart-matrix.mjs';

const [phase, tenantId, mode] = process.argv.slice(2);
assert.ok(['seed', 'restart', 'rebuild'].includes(phase));
assert.match(tenantId, /^drill-[a-f0-9-]{36}$/u);
assert.ok(['builtin', 'sales'].includes(mode));
assert.equal(process.env.MN_S3_BUCKET, 'muniu-kind-v2');
assert.equal(process.env.MN_S3_PREFIX, 'v2/kind-failover/');
assert.equal(new URL(process.env.MN_POSTGRES_URL).hostname, 'muniu-kind-postgres');
assert.equal(new URL(process.env.MN_S3_ENDPOINT).hostname, 'muniu-kind-minio');
assert.equal(new URL(process.env.MN_VAULT_ADDR).hostname, 'muniu-kind-vault');
const pool = createPostgresPool({ connectionString: process.env.MN_POSTGRES_URL, max: 2 });
const cas = new S3Cas({ bucket: process.env.MN_S3_BUCKET, prefix: process.env.MN_S3_PREFIX, client: new SigV4S3Client({
  endpoint: process.env.MN_S3_ENDPOINT, region: process.env.MN_S3_REGION,
  accessKeyId: process.env.MN_S3_ACCESS_KEY_ID, secretAccessKey: process.env.MN_S3_SECRET_ACCESS_KEY }) });
const keyProvider = new VaultTransitKeyProvider({ address: process.env.MN_VAULT_ADDR, token: process.env.MN_VAULT_TOKEN,
  mount: process.env.MN_VAULT_TRANSIT_MOUNT, keyName: process.env.MN_VAULT_TRANSIT_KEY, individuallyRevocable: true });
const store = new PostgresKernelStore({ pool, hmacKey: Buffer.from(process.env.MN_EVENT_HMAC_KEY, 'base64'),
  projectionJournal: { cas, keyProvider, namespaces: DEFAULT_PROJECTION_JOURNAL_NAMESPACES } });
const scope = { cas, keyProvider, store, tenantId, mode };
try {
  if (phase === 'seed') await seedRound(scope);
  const digest = await inspectRound(scope);
  if (phase === 'rebuild') {
    assert.equal(process.argv[5], digest);
    // Restrict the deletion to this round's random, prevalidated synthetic tenant.
    const removed = await pool.query('delete from mn_v2.projections where tenant_id=$1', [tenantId]);
    assert.ok(removed.rowCount >= 5);
    assert.equal((await pool.query('select * from mn_v2.projections where tenant_id=$1', [tenantId])).rowCount, 0);
    await store.rebuildProjections(tenantId);
    assert.equal(await inspectRound(scope), digest);
  }
  process.stdout.write(digest + '\n');
} finally { await pool.end(); }
