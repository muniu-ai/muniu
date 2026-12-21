// SPDX-License-Identifier: Apache-2.0
import type { EnterpriseContractTypes as Types } from '@mn/contracts';
import { EnterpriseApiFailure, type EnterpriseBrowserClient } from './client.js';
import { formatMoney } from './format.js';
import { sameSource } from './attention-model.js';
type Snapshot = Types['EnterpriseProviderSnapshot'];
export type SalesRecord = Types['EnterpriseProviderContentView'];
export type SalesAction = Types['EnterpriseProviderActionCreate']['action'];
export function salesSnapshots(rows: readonly Snapshot[], tenant: string, workspace: string, objectType: string) {
  const result = new Map<string, { version: bigint; snapshot: Snapshot }>();
  const versions = new Map<string, string>();
  for (const snapshot of rows) {
    const ref = snapshot.objectRef;
    if (!('provider' in ref) || ref.provider !== 'sales' || ref.workspaceId !== workspace || ref.tenantId !== tenant)
      throw new EnterpriseApiFailure({ status: 409, code: 'PROVIDER_SCOPE_MISMATCH' });
    if (ref.objectType !== objectType) continue;
    if (!/^[1-9][0-9]{0,19}$/u.test(ref.sourceVersion)) throw new EnterpriseApiFailure({ status: 409, code: 'SOURCE_VERSION_CONFLICT' });
    const id = JSON.stringify([ref.objectId, ref.sourceVersion]);
    if (versions.has(id) && versions.get(id) !== ref.digest) throw new EnterpriseApiFailure({ status: 409, code: 'SOURCE_VERSION_CONFLICT' });
    versions.set(id, ref.digest);
    const current = result.get(ref.objectId), version = BigInt(ref.sourceVersion);
    if (!current || current.version < version) result.set(ref.objectId, { version, snapshot });
  }
  return Array.from(result.values(), entry => entry.snapshot);
}
export function salesResponsibilities(config: Types['EnterpriseExecutionConfiguration'], objectType: string, action: SalesAction) {
  const binding = config.binding;
  const entry = binding?.bindings.find(item => item.objectType === objectType && item.provider === 'sales');
  if (!binding || binding.mode !== 'sales' || !entry?.allowedActions.includes(action)
    || !entry.supportedPorts.includes('prepareAction') || !entry.supportedPorts.includes('executeAction')
    || !entry.supportedPorts.includes('getReceipt') || !config.settings || config.settings.workspaceId !== binding.workspaceId
    || config.settings.tenantId !== binding.tenantId) return [];
  return config.settings.responsibilities.filter(role => role.capabilities.includes(action) && role.fieldClasses.includes('public')
    && (action !== 'issue_quote_package' || role.fieldClasses.includes('price'))).map(role => role.id);
}

export async function readSalesPage(api: EnterpriseBrowserClient, workspaceId: string, type: string, cursor: string | null, signal: AbortSignal) {
  const tenant = api.session?.tenantId;
  if (!tenant) throw new EnterpriseApiFailure({ status: 401, code: 'SESSION_EXPIRED' });
  const path = { workspaceId };
  const page = await api.query('listEnterpriseProviderChanges', { path, body: { cursor } }, signal);
  const snapshots = salesSnapshots(page.changes.map(row => row.snapshot), tenant, workspaceId, type);
  const rows: SalesRecord[] = [];
  for (const snapshot of snapshots) {
    signal.throwIfAborted();
    const item = await api.query('readEnterpriseProviderContent', { path, body: { reference: snapshot.protectedContentRef } }, signal);
    if (!sameSource(item.reference, snapshot.objectRef)) throw new EnterpriseApiFailure({ status: 409, code: 'SOURCE_VERSION_CONFLICT' });
    rows.push(item);
  }
  return { rows, next: page.changes.length && page.nextCursor !== cursor ? page.nextCursor : null };
}

export function salesSource(type: string): 'linked' | 'sales' | 'unavailable' {
  if (['project', 'milestone', 'delivery_version', 'customer_acceptance', 'metric_definition', 'operating_objective', 'business_review'].includes(type)) return 'linked';
  if (['customer', 'contact', 'opportunity', 'service_version', 'quote_version', 'contract', 'order',
    'payment_schedule', 'receipt', 'refund', 'expense', 'adjustment'].includes(type)) return 'sales';
  return 'unavailable';
}

export function quoteApprovalId(values: SalesRecord['values']): string | undefined {
  const reference = values.approvalReference;
  if (values.status !== 'approved' || !reference || typeof reference !== 'object' || !('id' in reference)
    || typeof reference.id !== 'string' || !reference.id.trim() || !('streamVersion' in reference)
    || typeof reference.streamVersion !== 'number' || !Number.isSafeInteger(reference.streamVersion) || reference.streamVersion < 1
    || !('digest' in reference) || typeof reference.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(reference.digest)
    || values.approvalId !== undefined && values.approvalId !== reference.id) return;
  return reference.id;
}

export function linkedLabel(title: string, id: string, values: Readonly<Record<string, unknown>>): string {
  if (typeof values.periodEnd !== 'string') return title;
  const parts = [title, values.periodEnd];
  const order = values.order, financial = values.financialMetrics;
  if (order && typeof order === 'object' && 'objectId' in order && typeof order.objectId === 'string')
    parts.push('订单 ' + order.objectId);
  if (financial && typeof financial === 'object' && 'period' in financial && financial.period
    && typeof financial.period === 'object' && 'netReceivedMinor' in financial.period && Number.isSafeInteger(financial.period.netReceivedMinor))
    parts.push('本期净回款 ' + formatMoney(financial.period.netReceivedMinor));
  parts.push('记录 ' + id);
  return parts.join(' · ');
}
