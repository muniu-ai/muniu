// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalManifestPayload, verifyReleaseSignature } from './industry-delivery-release-gate.mjs';
import { matchRecoveryReceipt } from './lib/recovery-receipt.mjs';
import { verifyJointRecovery } from './joint-recovery.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
function instant(value) {
  assert.ok(typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value, 'INVALID_TIMESTAMP');
  return Date.parse(value);
}
export async function reviewRecovery(manifest, trust, directory, report, { now = Date.now() } = {}) {
  const baseline = await readFile(new URL('../docs/enterprise-acceptance/baseline.json', import.meta.url));
  const lock = JSON.parse(await readFile(new URL('../docs/enterprise-acceptance/baseline.lock.json', import.meta.url)));
  assert.equal(digest(baseline), lock.sha256, 'BASELINE_CHANGED');
  const { capacity } = JSON.parse(baseline);
  const ledger = new Map(), local = new Map();
  const inventory = await verifyJointRecovery(manifest, trust, directory, { now, onVerifiedEffects(external, restored) {
    for (const op of external) ledger.set(op.operationKey, op);
    for (const op of restored) local.set(op.operationKey, op);
  } });
  const keys = trust.keys.filter(key => key.keyId === report.signature?.keyId);
  assert.ok(keys.length === 1 && keys[0].revoked === false && keys[0].algorithm === 'Ed25519', 'RECOVERY_TRUST_REQUIRED');
  verifyReleaseSignature(report, keys[0].publicKeyPem);
  assert.ok(report.schemaVersion === 1 && report.kind === 'recovery_exercise' && report.checkpointId === inventory.checkpointId
    && report.checkpointSha256 === digest(canonicalManifestPayload(manifest)), 'CHECKPOINT_MISMATCH');
  const stopped = instant(inventory.coverageEnd), recovered = instant(report.businessVerifiedAt);
  assert.ok(instant(report.isolationStartedAt) <= stopped && stopped <= instant(report.restoreStartedAt)
    && instant(report.restoreStartedAt) <= instant(report.restoredAt) && instant(report.restoredAt) <= recovered && recovered <= now,
  'RESTORE_TIMELINE_INVALID');
  const rpoMinutes = (stopped - instant(inventory.coverageStart)) / 60000;
  const rtoMinutes = (recovered - stopped) / 60000;
  assert.ok(rpoMinutes >= 0 && rpoMinutes <= capacity.disasterRpoMinutes, 'RPO_EXCEEDED');
  assert.ok(rtoMinutes <= capacity.disasterRtoHours * 60, 'RTO_EXCEEDED');
  for (const field of ['postgresVerified', 'objectStoreVerified', 'keyAccessVerified', 'currentRevocationsVerified', 'externalLedgerComplete'])
    assert.ok(report[field] === true, 'RESTORE_PROOF_MISSING');
  for (const field of ['lostCommittedEvents', 'forbiddenDispatches', 'forbiddenExternalWrites', 'replayedInputs'])
    assert.ok(report[field] === 0, 'ISOLATION_VIOLATION');
  assert.ok(Array.isArray(report.reconciliations), 'RECONCILIATIONS_REQUIRED');
  const pending = new Set(inventory.reconcileOperationKeys);
  for (const entry of report.reconciliations) {
    assert.ok(pending.delete(entry.operationKey), 'UNEXPECTED_OR_DUPLICATE_OPERATION');
    assert.ok([entry.tenantId, entry.connectionId].every(id => typeof id === 'string' && id.trim().length > 0)
      && entry.operationRestored === true && entry.repeatedWrites === 0 && ['succeeded', 'not_executed'].includes(entry.outcome)
      && typeof entry.receiptSha256 === 'string' && /^[a-f0-9]{64}$/u.test(entry.receiptSha256), 'RECEIPT_REQUIRED');
    matchRecoveryReceipt(entry, ledger.get(entry.operationKey), local.get(entry.operationKey));
    assert.ok(instant(report.restoredAt) <= instant(entry.observedAt) && instant(entry.observedAt) <= recovered, 'RECEIPT_OUTSIDE_RECOVERY');
  }
  assert.equal(pending.size, 0, 'UNRECONCILED_OPERATIONS');
  return { status: 'signed_evidence_checked', rpoMinutes, rtoMinutes, reconciled: report.reconciliations.length,
    productionAdmission: false, replayAllowed: false, verifiedLiveEnvironment: false };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 6) throw new Error('MANIFEST TRUST DIRECTORY REPORT');
    const read = async path => JSON.parse(await readFile(path, 'utf8'));
    const [, , manifest, trust, dir, report] = process.argv;
    console.log(JSON.stringify(await reviewRecovery(await read(manifest), await read(trust), dir, await read(report))));
  } catch {
    console.error(JSON.stringify({ status: 'blocked', productionAdmission: false, replayAllowed: false }));
    process.exitCode = 1;
  }
}
