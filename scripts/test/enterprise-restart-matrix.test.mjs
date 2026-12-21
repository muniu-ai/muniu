// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PROJECTION_JOURNAL_NAMESPACES, SqliteStorage, FileCas, InMemoryKeyProvider } from '@mn/storage';
import { seedRound, inspectRound } from '../lib/enterprise-restart-matrix.mjs';

for (const mode of ['builtin', 'sales']) test('R04 重开数据库后核对真实任务、批准、预算、来源、收件箱和已撤销身份 ' + mode, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mn-r04-'));
  const options = { cas: new FileCas({ rootDir: join(root, 'objects') }), keyProvider: new InMemoryKeyProvider(randomBytes(32)),
    mode, tenantId: 'drill-' + randomUUID() };
  const storage = { databaseFile: join(root, 'state.sqlite'), hmacKey: randomBytes(32), projectionJournal: {
    cas: options.cas, keyProvider: options.keyProvider, namespaces: DEFAULT_PROJECTION_JOURNAL_NAMESPACES } };
  let store = new SqliteStorage(storage);
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  await assert.rejects(inspectRound({ store, ...options }));
  await seedRound({ store, ...options });
  const before = await inspectRound({ store, ...options });
  assert.match(before, /^[a-f0-9]{64}$/u);
  await store.close();
  store = new SqliteStorage(storage);
  assert.equal(await inspectRound({ store, ...options }), before);
  await store.rebuildProjections(options.tenantId);
  assert.equal(await inspectRound({ store, ...options }), before);
  await assert.rejects(inspectRound({ store, ...options, mode: mode === 'sales' ? 'builtin' : 'sales' }));
});
