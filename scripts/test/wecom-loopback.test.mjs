// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { SqliteStorage, InMemoryKeyProvider, FileCas, DEFAULT_PROJECTION_JOURNAL_NAMESPACES } from '@mn/storage';
import { exerciseWecom } from '../lib/wecom-drill.mjs';

test('两个接入实例对接真实回环 WebSocket，身份、去重、接管、轮换和租户归属共同生效', { timeout: 25000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mn-e71-bot-'));
  const projectionJournal = { cas: new FileCas({ rootDir: join(root, 'cas') }),
    keyProvider: new InMemoryKeyProvider(randomBytes(32)), namespaces: DEFAULT_PROJECTION_JOURNAL_NAMESPACES };
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  const store = new SqliteStorage({ databaseFile: join(root, 'check.sqlite'), hmacKey: randomBytes(32), projectionJournal, now });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const result = await exerciseWecom({ create: () => ({ store, jobs: store, ...projectionJournal }),
    now: () => now().toISOString(), advance: () => { offset += 31000; } });
  assert.deepEqual(result, { connections: 2, heartbeats: 2, accepted: 1, quarantined: 1, syntheticChannel: true });
});
