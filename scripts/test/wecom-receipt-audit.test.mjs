// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, symlink, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { canonicalManifestPayload } from '../industry-delivery-release-gate.mjs';
import { wecomReceiptAudit } from '../lib/wecom-receipt-audit.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'mn-notice-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'receipts'), trustedKeysFile = join(root, 'keys.json');
  await mkdir(directory);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = { keyId: 'audit', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }), algorithm: 'Ed25519', revoked: false };
  const trust = patch => writeFile(trustedKeysFile, JSON.stringify({ keys: [{ ...key, ...patch }] }));
  await trust({});
  const config = { directory, trustedKeysFile };
  const read = wecomReceiptAudit(config);
  const ref = { tenantId: 'a', workspaceId: 'b', connectionId: 'bot', operationKey: 'notice-' + '0'.repeat(64), digest: '1'.repeat(64) };
  const file = join(directory, ref.operationKey + '.json'), evidence = join(directory, ref.operationKey + '.receipt');
  const bytes = Buffer.from('synthetic-status-only');
  const evidenceDigest = createHash('sha256').update(bytes).digest('hex');
  const seal = async patch => {
    const body = { schemaVersion: 1, kind: 'wecom_notice_receipt', ...ref, outcome: 'accepted_by_channel',
      evidenceDigest, observedAt: new Date().toISOString(), ...patch };
    const signature = { algorithm: 'Ed25519', keyId: key.keyId, value: sign(null, canonicalManifestPayload(body), privateKey).toString('base64') };
    await writeFile(file, JSON.stringify({ ...body, signature }));
  };
  return { read, ref, trust, file, evidence, config, bytes, evidenceDigest, seal };
}
test('独立签名和原始回执必须同时匹配，拒绝伪造、撤销及错租户', async t => {
  const f = await setup(t);
  const lookup = () => f.read(f.ref);
  assert.equal(await lookup(), undefined);
  await f.seal({}); assert.equal(await lookup(), undefined);
  await writeFile(f.evidence, f.bytes);
  assert.deepEqual(await lookup(), { ...f.ref, evidenceDigest: f.evidenceDigest, outcome: 'accepted_by_channel' });
  await writeFile(f.evidence, 'corrupted'); assert.equal(await lookup(), undefined);
  await writeFile(f.evidence, f.bytes);
  for (const field of ['tenantId','workspaceId','connectionId','operationKey','digest','outcome','observedAt']) {
    await f.seal({ [field]: 'other' });
    assert.equal(await lookup(), undefined);
  }
  await f.seal({ outcome: 'not_sent' }); assert.equal(await lookup(), undefined);
  await f.seal({ outcome: 'not_sent', noEffectConfirmed: true });
  assert.equal((await lookup()).outcome, 'not_sent');
  await f.trust({ revoked: true }); assert.equal(await lookup(), undefined);
  await f.trust({}); await f.seal({});
  const { readFile } = await import('node:fs/promises');
  const body = JSON.parse(await readFile(f.file, 'utf8'));
  body.evidenceDigest = 'f'.repeat(64);
  await writeFile(f.file, JSON.stringify(body));
  assert.equal(await lookup(), undefined);
});
test('拒绝目录外查找、同源信任清单和链接替换', async t => {
  const f = await setup(t);
  assert.throws(() => wecomReceiptAudit({ ...f.config, directory: '.' }));
  assert.throws(() => wecomReceiptAudit({ ...f.config, trustedKeysFile: join(f.config.directory, 'key.json') }));
  assert.equal(await f.read({ ...f.ref, operationKey: '../other' }), undefined);
  await f.seal({});
  await writeFile(f.evidence, f.bytes);
  await unlink(f.evidence);
  await symlink(f.config.trustedKeysFile, f.evidence);
  assert.equal(await f.read(f.ref), undefined);
});
