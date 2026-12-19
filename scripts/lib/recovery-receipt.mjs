// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';

// A local success or an unsigned assertion is never evidence of non-execution.
// Callers supply a verified external ledger, never data from a request body.
export function matchRecoveryReceipt(entry, external, local) {
  assert.ok(external && entry.operationKey === external.operationKey, 'EXTERNAL_OPERATION_MISSING');
  for (const field of ['tenantId', 'connectionId']) {
    assert.ok(typeof entry[field] === 'string' && entry[field].trim()
      && external[field] === entry[field] && (!local || local[field] === entry[field]), 'RECOVERY_SCOPE_MISMATCH');
  }
  const success = external.state === 'succeeded';
  const provenNegative = ['failed', 'cancelled'].includes(external.state) && external.noEffectConfirmed === true;
  assert.ok((success || provenNegative) && entry.outcome === (success ? 'succeeded' : 'not_executed')
    && (!local || local.operationKey === entry.operationKey)
    && (!local?.receiptSha256 || local.receiptSha256 === external.receiptSha256)
    && (local?.state !== 'succeeded' || success)
    && (!local?.noEffectConfirmed || !success), 'CONFLICTING_OR_UNKNOWN_RECEIPT');
  assert.ok(typeof entry.receiptSha256 === 'string' && /^[a-f0-9]{64}$/u.test(entry.receiptSha256)
    && external.receiptSha256 === entry.receiptSha256, 'RECEIPT_MISMATCH');
}
