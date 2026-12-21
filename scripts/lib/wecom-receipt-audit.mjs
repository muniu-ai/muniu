// SPDX-License-Identifier: Apache-2.0
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { verifyReleaseSignature } from '../industry-delivery-release-gate.mjs';

function outside(root, file) {
  const path = relative(root, file);
  return path === '..' || path.startsWith('..' + sep);
}
async function readPrivate(path, max) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > max) throw new Error('AUDIT_FILE_INVALID');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('AUDIT_FILE_CHANGED');
    return bytes.subarray(0, offset);
  } finally { await file.close(); }
}

/** Read-only import from an independent operator. Nothing in the browser can supply the outcome or trust root. */
export function wecomReceiptAudit(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)
      || Object.keys(config).sort().join(',') !== 'directory,trustedKeysFile'
      || typeof config.directory !== 'string' || typeof config.trustedKeysFile !== 'string'
      || !isAbsolute(config.directory) || !isAbsolute(config.trustedKeysFile)
      || !outside(resolve(config.directory), resolve(config.trustedKeysFile))) throw new Error('WECOM_AUDIT_CONFIG_INVALID');
  const directory = resolve(config.directory), trust = resolve(config.trustedKeysFile);
  return async reference => {
    try {
      if (!/^notice-[a-f0-9]{64}$/u.test(reference.operationKey)) return;
      const root = await realpath(directory);
      if (!outside(root, await realpath(trust))) return;
      const base = join(root, reference.operationKey);
      const report = JSON.parse((await readPrivate(base + '.json', 16384)).toString('utf8'));
      if (report.schemaVersion !== 1 || report.kind !== 'wecom_notice_receipt'
          || !['accepted_by_channel', 'not_sent'].includes(report.outcome)
          || (report.outcome === 'not_sent' ? report.noEffectConfirmed !== true : report.noEffectConfirmed !== undefined)
          || typeof report.observedAt !== 'string' || !Number.isFinite(Date.parse(report.observedAt))
          || new Date(report.observedAt).toISOString() !== report.observedAt || Date.parse(report.observedAt) > Date.now()
          || (reference.committedAt && Date.parse(report.observedAt) < Date.parse(reference.committedAt))
          || !['tenantId','workspaceId','connectionId','operationKey','digest'].every(k => report[k] === reference[k])) return;
      const bytes = await readPrivate(base + '.receipt', 1024 * 1024);
      if (createHash('sha256').update(bytes).digest('hex') !== report.evidenceDigest) return;
      const trusted = JSON.parse((await readPrivate(trust, 256 * 1024)).toString('utf8'));
      const keys = trusted.keys.filter(k => k.keyId === report.signature?.keyId);
      if (keys.length !== 1 || !keys[0].keyId || keys[0].revoked !== false || keys[0].algorithm !== 'Ed25519') return;
      verifyReleaseSignature(report, keys[0].publicKeyPem);
      return { ...reference, outcome: report.outcome, evidenceDigest: report.evidenceDigest };
    } catch { return undefined; }
  };
}
