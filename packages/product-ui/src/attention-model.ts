// SPDX-License-Identifier: Apache-2.0
import type { EnterpriseContractTypes as Types } from '@mn/contracts';
export type Goal = Types['EnterpriseGoalView'];
export type Row = Types['EnterpriseActionList']['actions'][number];
type Node = NonNullable<Goal['plan']>['nodes'][number];
type Approval = Types['EnterpriseExecutionApprovalView'];
type Target = Types['EnterpriseProviderObjectReference'];
export const buckets = { person: '等我决定', verify: '待核对', running: '执行中', queued: '排队中', waiting: '等待中', done: '已结束' } as const;
export type Bucket = keyof typeof buckets;
export const actions = { create_followup_task: '创建跟进待办', update_followup_date: '调整跟进日期', issue_quote_package: '生成正式报价文件' };
export function goalBucket(goal: Pick<Goal, 'paused' | 'status'> & { attempts: readonly Pick<Goal['attempts'][number], 'status'>[] }): Bucket {
  if (goal.status === 'needs_reconciliation') return 'verify';
  if (['completed', 'cancelled'].includes(goal.status)) return 'done';
  if (goal.paused || ['awaiting_authorization', 'awaiting_acceptance', 'waiting_person', 'failed', 'draft'].includes(goal.status)) return 'person';
  if (goal.status === 'waiting_external') return 'waiting';
  return goal.attempts.some(a => a.status === 'queued') && !goal.attempts.some(a => a.status === 'running') ? 'queued' : 'running';
}
export function actionBucket(item: Pick<Row, 'status' | 'canDecide'>): Bucket {
  if (item.status === 'needs_reconciliation') return 'verify';
  if (item.status === 'settled') return 'done';
  if (item.status === 'awaiting_approval') return item.canDecide ? 'person' : 'waiting';
  return item.status === 'committed' ? 'running' : 'queued';
}
function stable(value: unknown): string {
  return JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
}
export const sameSource = (a: Target, b: Target) => stable(a) === stable(b);
export function comparePlan(before: readonly Node[], after: readonly Node[]) {
  const previous = new Map(before.map(node => [node.id, node]));
  const changes = after.map(node => {
    const prior = previous.get(node.id);
    previous.delete(node.id);
    return { node, previous: prior, change: !prior ? 'added' : stable(prior) === stable(node) ? 'same' : 'changed' };
  });
  for (const node of previous.values()) changes.push({ node, previous: node, change: 'removed' });
  return changes;
}
type PreviewAction = Pick<Types['EnterpriseActionView']['action'], 'id' | 'action' | 'tenantId' | 'workspaceId' | 'target' | 'operationKey'
  | 'providerBindingVersion' | 'inputDigest' | 'expiresAt' | 'executionApprovalRef' | 'businessApprovalRef' | 'authorityRevisionId'>;
export function matchPreview(action: PreviewAction, approval: Pick<Approval, 'id' | 'actionId' | 'authorityRevisionId'>,
  preview: Types['EnterpriseProviderActionPreview']): boolean {
  const { request } = preview;
  return approval.actionId === action.id && approval.id === action.executionApprovalRef && approval.authorityRevisionId === action.authorityRevisionId
    && request.operationKey === action.operationKey && action.action === request.action && action.expiresAt === request.expiresAt
    && request.providerBindingVersion === action.providerBindingVersion && action.tenantId === request.tenantId
    && action.workspaceId === request.workspaceId && sameSource(action.target, request.target) && action.inputDigest === preview.inputDigest
    && action.businessApprovalRef === ('businessApprovalRef' in request ? request.businessApprovalRef : undefined);
}
export function changeInput(approval: Pick<Approval, 'id' | 'streamVersion' | 'actionDigest'>, decision: 'approve_once' | 'deny') {
  return { path: { approvalId: approval.id }, body: { decision, expectedStreamVersion: approval.streamVersion, actionDigest: approval.actionDigest } };
}
