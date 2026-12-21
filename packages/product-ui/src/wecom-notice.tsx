// SPDX-License-Identifier: Apache-2.0
import { useState } from 'react';
import { MessageCircle, ShieldCheck } from 'lucide-react';
import type { EnterpriseContractTypes as Types } from '@mn/contracts';
import { EnterpriseApiFailure, type EnterpriseBrowserClient } from './client.js';
import { Dialog, ErrorNotice, LoadingState, useResource } from './components.js';
import { formatDate } from './format.js';
import { useMutation } from './use-mutation.js';
import type { Bucket } from './attention-model.js';

export type Notice = Types['WecomNoticeView'];
const statuses: Record<Notice['status'], string> = {
  candidate: '待准备', awaiting_approval: '待批准', declined: '已拒绝', queued: '等待发送',
  committed: '等待渠道回执', needs_reconciliation: '待核对', accepted_by_channel: '渠道已接受',
  blocked: '已阻止发送', not_sent: '已确认未发送',
};
export function noticePhase(row: Notice): { bucket: Bucket; status: string } {
  if (row.status === 'awaiting_approval' && !row.canDecide)
    return { bucket: 'done', status: row.expired ? '审批已过期' : '审批已失效' };
  const bucket = ({ candidate: 'person', awaiting_approval: 'person', queued: 'queued', committed: 'waiting',
    needs_reconciliation: 'verify', accepted_by_channel: 'done', blocked: 'done', declined: 'done', not_sent: 'done' } as const)[row.status];
  return { bucket, status: statuses[row.status] };
}
const destination = (row: Notice) => row.destination === 'group' ? '原企业微信群' : '原企业微信单聊';
const finalText: Partial<Record<Notice['status'], string>> = {
  queued: '通知等待发送。无需再次批准。',
  committed: '已经提交发送请求，请等待原渠道的回执。',
  declined: '已拒绝本次通知。经营目标不受影响。',
  blocked: '发送条件已变化，系统已阻止本次发送。',
  accepted_by_channel: '企业微信已接受这条通知，收件人是否已读尚不确定。',
  not_sent: '独立回执已确认未发送。系统不会自动重发。',
};

export function WecomNoticeDialog({ api, workspaceId, item, close, done }: {
  api: EnterpriseBrowserClient; workspaceId: string; item: Notice;
  close: () => void; done: (message: string) => void;
}) {
  const path = { workspaceId, noticeId: item.id };
  const [confirmed, setConfirmed] = useState('');
  const detail = useResource(workspaceId, 'wecom-notice:' + item.id, async signal => {
    const row = await api.query('getWecomNotice', { path }, signal);
    if (row.workspaceId !== workspaceId || row.id !== item.id)
      throw new EnterpriseApiFailure({ status: 403, code: 'OBJECT_SCOPE_MISMATCH' });
    return row;
  });
  const prepare = useMutation(api, 'prepareWecomNotice', () => { setConfirmed(''); detail.reload(); });
  const decide = useMutation(api, 'decideWecomNotice', result =>
    done(result.status === 'declined' ? '已拒绝发送，未创建发送任务。' : '通知已批准，等待渠道发送。'));
  const verify = useMutation(api, 'reconcileWecomNotice', result =>
    done(result.status === 'accepted_by_channel' ? '已核对原回执，渠道已接受通知。' : '已核对原回执，确认未发送。'));
  const busy = prepare.busy || decide.busy || verify.busy;
  const uncertain = prepare.uncertain || decide.uncertain || verify.uncertain;
  const error = prepare.error ?? decide.error ?? verify.error;
  const row = detail.data;
  const phase = row && noticePhase(row);
  const confirmation = row ? [workspaceId, row.id, row.streamVersion, row.digest].join('/') : '';
  return <Dialog title="企业微信通知" onClose={close} busy={busy}>
    {detail.status === 'loading' && <LoadingState />}
    {detail.status === 'error' && <ErrorNotice error={detail.error} onRetry={detail.reload} />}
    {row && phase && <div className="mn-work-detail mn-wx-detail">
      <div className="mn-wx-heading"><strong>{row.goalTitle ?? '通知处理记录'}</strong>
        <span className={'mn-work-phase mn-phase-' + phase.bucket}>{phase.status}</span>
      </div>
      {row.destination && row.content && <section className="mn-wx-preview" aria-label="通知预览">
        <div><MessageCircle size={18} aria-hidden="true" /><strong>{destination(row)}</strong>
          <span>会话校验码 {row.destinationHint}</span></div>
        <p>{row.content}</p>
        <small>仅发送以上提示。查看工作台仍需登录并验证权限。</small>
      </section>}
      <dl className="mn-details">
        {row.goalTitle && <><dt>目标版本</dt><dd>第 {row.goalVersion} 版</dd></>}
        {row.status === 'candidate' && <><dt>目标截止时间</dt><dd>{formatDate(row.expiresAt)}</dd></>}
        {row.status === 'awaiting_approval' && <><dt>审批有效期</dt><dd>{formatDate(row.expiresAt)}</dd></>}
        {row.receivedAt && <><dt>接收时间</dt><dd>{formatDate(row.receivedAt)}</dd></>}
        {row.operationKey && <><dt>原操作标识</dt><dd>{row.operationKey.slice(0, 15)}…{row.operationKey.slice(-10)}</dd></>}
      </dl>
      <details className="mn-wx-identifiers">
        <summary>核对完整标识与摘要</summary>
        {row.operationKey && <><strong>原操作标识</strong><code>{row.operationKey}</code></>}
        <strong>动作摘要</strong><code>{row.digest}</code>
        {row.receiptDigest && <><strong>回执摘要</strong><code>{row.receiptDigest}</code></>}
      </details>
      {error !== undefined && <ErrorNotice error={error} />}
      {uncertain && <p role="alert">提交结果尚未确认。请先刷新原记录，避免重复操作。</p>}
      {row.status === 'candidate' && <section className="mn-work-confirm">
        <p>准备后还需单独批准。此步不会发送消息。</p>
        <button type="button" className="mn-button" disabled={busy || uncertain || row.expired || !row.content}
          onClick={() => prepare.submit({ path, body: { expectedStreamVersion: 0, expectedGoalVersion: row.goalVersion, digest: row.digest } })}>准备通知</button>
      </section>}
      {row.status === 'awaiting_approval' && (row.canDecide && row.content && row.destination
        ? <section className="mn-wx-decision">
            <label><input type="checkbox" checked={confirmed === confirmation} disabled={busy || uncertain}
              onChange={event => setConfirmed(event.target.checked ? confirmation : '')} />我已核对原会话和发送内容</label>
            <div><button type="button" className="mn-button-secondary" disabled={busy || uncertain}
              onClick={() => decide.submit({ path, body: { decision: 'deny', expectedStreamVersion: row.streamVersion, digest: row.digest } })}>拒绝发送</button>
              <button type="button" className="mn-button" disabled={busy || uncertain || confirmed !== confirmation}
                onClick={() => decide.submit({ path, body: { decision: 'approve_once', expectedStreamVersion: row.streamVersion, digest: row.digest } })}>批准发送</button></div>
          </section>
        : <p role="status">审批已过期或来源权限已变化。请返回工作台重新核对。</p>)}
      {row.status === 'needs_reconciliation' && <section className="mn-wx-audit">
        <strong><ShieldCheck size={17} aria-hidden="true" />核对发送结果</strong>
        <p>渠道结果未知。只查询原操作的独立回执，不会重新发送。</p>
        {row.canReconcile
          ? <button type="button" className="mn-button" disabled={busy || uncertain}
              onClick={() => verify.submit({ path, body: { expectedStreamVersion: row.streamVersion, digest: row.digest } })}>核对原回执</button>
          : <p>{!row.reviewer ? '请由企业管理员核对原回执。' : '尚未配置独立回执来源。请保留原操作，待接入后再核对。'}</p>}
      </section>}
      {finalText[row.status] && <p role="status">{finalText[row.status]}</p>}
      {(uncertain || error || row.status === 'queued' || row.status === 'committed') &&
        <button type="button" className="mn-link-button" disabled={busy} onClick={() => { setConfirmed(''); detail.reload(); }}>刷新原记录</button>}
    </div>}
  </Dialog>;
}
