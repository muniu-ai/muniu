// SPDX-License-Identifier: Apache-2.0
import { useState, type ReactNode } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import type { EnterpriseContractTypes as Types } from '@mn/contracts';
import { EnterpriseApiFailure, type EnterpriseBrowserClient } from './client.js';
import { Dialog, EmptyState, ErrorNotice, LoadingState, PageHeading, useResource } from './components.js';
import { FIELD_LABELS, OBJECT_LABELS, objectTitle } from './business-fields.js';
import { formatDate, formatMoney, statusLabel } from './format.js';
import { useMutation } from './use-mutation.js';
import { noticePhase, WecomNoticeDialog, type Notice } from './wecom-notice.js';
import { actionBucket, actions, buckets, changeInput, comparePlan, goalBucket, matchPreview, sameSource, type Bucket, type Goal, type Row } from './attention-model.js';

type Props = { api: EnterpriseBrowserClient; workspaceId: string };
type Callbacks = { close: () => void; done: (message: string) => void };
type Item = { bucket: Bucket; title: string; subtitle: string; status: string; date: string } &
  ({ kind: 'action'; data: Row } | { kind: 'goal'; data: Goal } | { kind: 'notice'; data: Notice });
const phases = { prepared: '待执行', awaiting_approval: '待批准', committed: '已承诺执行', needs_reconciliation: '待核对', settled: '已结算' };
const outcomes = { succeeded: '执行成功', unknown: '结果未知', pending: '等待回执', not_executed: '确认未执行' };
const effects = { read: '只读分析', draft: '生成草稿', internal_write: '写入内部记录', formal_action: '正式动作' };
const changes: Record<string, string> = { added: '新增', changed: '已调整', removed: '已移除', same: '保留' };
const capabilityNames: Record<string, string> = { 'business.analyze': '业务分析', 'business.review': '业务复核', ...actions };
const labelFor = (key: string) => capabilityNames[key] ?? key;
const receiptState = (action: Types['EnterpriseActionView']) => action.localOutcome === 'cancelled' ? '已取消'
  : action.receipt ? outcomes[action.receipt.status] : phases[action.action.status];

export function AttentionPage({ api, workspaceId }: Props) {
  const [filter, setFilter] = useState<Bucket | 'all'>('all');
  const [selected, setSelected] = useState<Item>();
  const [message, setMessage] = useState('');
  const state = useResource(workspaceId, 'attention', async signal => {
    const goals = await api.query('listOperatingGoals', { path: { workspaceId } }, signal);
    const tasks = await api.query('listEnterpriseActions', { path: { workspaceId } }, signal);
    const notices = await api.query('listWecomNotices', { path: { workspaceId } }, signal);
    if (goals.goals.some(goal => goal.workspaceId !== workspaceId) || notices.items.some(n => n.workspaceId !== workspaceId)) throw new EnterpriseApiFailure({ status: 403, code: 'OBJECT_SCOPE_MISMATCH' });
    const items: Item[] = [
      ...notices.items.map((n): Item => ({ kind: 'notice', data: n, ...noticePhase(n), title: '企业微信通知',
        subtitle: n.goalTitle ?? ('原操作 ' + (n.operationKey?.slice(-12) ?? n.id.slice(-12))),
        date: ['candidate', 'awaiting_approval'].includes(n.status) ? n.expiresAt : '' })),
      ...goals.goals.map((goal): Item => ({ kind: 'goal', bucket: goalBucket(goal), data: goal, title: goal.spec.title,
        status: goalBucket(goal) === 'verify' ? '待核对' : goal.paused ? '已暂停' : goal.cancelRequested ? '取消处理中' : goalBucket(goal) === 'queued' ? '排队中' : statusLabel(goal.status),
        subtitle: goal.plan ? '计划第 ' + goal.plan.revision + ' 版' : '经营目标', date: goal.spec.budget.deadline })),
      ...tasks.actions.map((row): Item => ({ kind: 'action', bucket: actionBucket(row), data: row, title: actions[row.action],
        status: row.cancelRequested && row.status !== 'settled' ? '取消处理中' : phases[row.status],
        subtitle: row.provider === 'sales' ? 'Sales 执行' : '内置执行', date: row.expiresAt })),
    ];
    const order = Object.keys(buckets);
    items.sort((a, b) => order.indexOf(a.bucket) - order.indexOf(b.bucket) || Date.parse(a.date) - Date.parse(b.date));
    return { items, more: goals.hasMore || tasks.hasMore || notices.hasMore };
  });
  const rows = state.data?.items ?? [];
  const shown = rows.filter(row => filter === 'all' || filter === row.bucket);
  const close = () => setSelected(undefined);
  const done = (notice: string) => { close(); setMessage(notice); state.reload(); };
  return <>
    <PageHeading title="待我处理" description="核对目标、执行请求和企业微信通知。" action={<button type="button" className="mn-button-secondary" onClick={() => { setMessage(''); state.reload(); }}><RefreshCw size={15} />刷新</button>} />
    {message && <p className="mn-work-notice" role="status">{message}</p>}
    {state.status === 'loading' && <LoadingState />}
    {state.status === 'error' && <ErrorNotice error={state.error} onRetry={state.reload} />}
    {state.data && <section className="mn-panel">
      <div className="mn-work-filter" role="group" aria-label="事项状态">
        {(['all', ...Object.keys(buckets)] as const).map(value => {
          const key = value as Bucket | 'all';
          return <button key={key} type="button" aria-pressed={key === filter} onClick={() => setFilter(key)}>
            {key === 'all' ? '全部' : buckets[key]} <span>{key === 'all' ? rows.length : rows.filter(item => item.bucket === key).length}</span>
          </button>;
        })}
      </div>
      {state.data.more && <p className="mn-panel-body">仅统计本页已载入的事项，每类最多显示 100 条。</p>}
      {shown.length ? <div className="mn-table-wrap"><table className="mn-table mn-work-table"><thead><tr><th>事项</th><th>处理进度</th><th>截止时间</th><th>操作</th></tr></thead><tbody>
        {shown.map(item => <tr key={item.kind + item.data.id}><td><button type="button" className="mn-link-button" onClick={() => { setMessage(''); setSelected(item); }}>{item.title}</button>
          <span className="mn-table-secondary">{item.subtitle}</span></td><td><span className={'mn-work-phase mn-phase-' + item.bucket}>{item.status}</span></td>
          <td>{item.date ? formatDate(item.date) : '—'}</td><td><button type="button" className="mn-link-button" aria-label={'查看' + item.title} onClick={() => setSelected(item)}>查看详情<ChevronRight size={14} /></button></td></tr>)}
      </tbody></table></div> : <EmptyState title={filter === 'all' ? '暂无待处理事项' : '此状态下暂无事项'} detail={filter === 'all' ? '获准查看的目标与执行请求会显示在这里。' : '可切换到其他状态查看。'} />}
    </section>}
    {selected?.kind === 'notice' && <WecomNoticeDialog {...{ api, workspaceId, close, done }} item={selected.data} />}
    {selected?.kind === 'action' && <ActionDialog {...{ api, workspaceId, close, done }} row={selected.data} />}
    {selected?.kind === 'goal' && <GoalDialog {...{ api, workspaceId, close, done }} item={selected.data} />}
  </>;
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return <div className="mn-detail-pair"><dt>{label}</dt><dd>{children}</dd></div>;
}
function sourceName(ref: Types['EnterpriseProviderObjectReference']) {
  return (OBJECT_LABELS[ref.objectType] ?? ref.objectType) + ' ' + ref.objectId + ' · 第 ' + ('sourceVersion' in ref ? ref.sourceVersion : ref.streamVersion) + ' 版';
}
function Report({ api, workspaceId, goal, attempt }: Props & { goal: Goal; attempt: Goal['attempts'][number] }) {
  const report = useResource(workspaceId, 'report:' + attempt.id, async signal => {
    const result = await api.query('getOperatingGoalReport', { path: { goalId: goal.id, attemptId: attempt.id } }, signal);
    if (result.goalId !== goal.id || result.kind !== attempt.kind) throw new EnterpriseApiFailure({ status: 409, code: 'SOURCE_VERSION_CONFLICT' });
    return result;
  });
  const value = report.data;
  if (report.status === 'error') return <ErrorNotice error={report.error} onRetry={report.reload} />;
  if (!value) return <LoadingState />;
  return <section className="mn-work-report"><h3>候选结果</h3>
    <p>{value.kind === 'planning' ? value.content.reason : value.content.summary}</p>
    {value.kind === 'planning' && value.content.nodes.map(node => <p key={node.id}>{labelFor(node.capabilityId)} · {node.acceptanceCriteria.join('、')}</p>)}
    {value.kind === 'task' && <>
      {value.content.findings.map((finding, index) => <div key={index}><p>{finding.text}</p><span className="mn-table-secondary">{finding.sources.map(sourceName).join('、')}</span></div>)}
      {value.content.acceptance.map((item, index) => <p key={index}>{item.criterion} · {({ satisfied: '满足', missing: '缺少依据', unknown: '待核实' })[item.status]}</p>)}
      {value.content.unknown.map((item, index) => <p key={index}>待核实 · {item}</p>)}
    </>}
  </section>;
}

function Plan({ goal }: { goal: Goal }) {
  const plan = goal.plan, prior = goal.previousPlan;
  if (!plan) return <p>尚无已提交的执行计划。</p>;
  return <section className="mn-work-plan"><h3>执行计划 · 第 {plan.revision} 版</h3><p>{plan.reason}</p>
    {prior && <p>与第 {prior.revision} 版对比</p>}
    {comparePlan(prior?.nodes ?? [], plan.nodes).map(({ node, previous, change }) => {
      const summary = (step: typeof node) => <><strong>{step.id} · {labelFor(step.capabilityId)} ({step.capabilityVersion})</strong>
        <p>{effects[step.effect]} · {formatMoney(step.budget.maxCostMinor)} 以内 · {step.budget.maxTokens} Token · {formatDate(step.budget.deadline)}</p>
        {step.dependsOn.length > 0 && <p>先完成 {step.dependsOn.join('、')}</p>}
        {step.modelBindingId && <p>模型配置 {step.modelBindingId}</p>}
        {step.inputRefs.map(ref => <p key={ref.digest}>{sourceName(ref)}</p>)}
        <p>{step.acceptanceCriteria.join('、')}</p></>;
      return <article key={node.id} data-change={change}>
        {prior && <span className="mn-work-phase">{changes[change]}</span>}
        {change === 'changed' && previous && <details><summary>调整前</summary>{summary(previous)}</details>}
        {summary(node)}
      </article>;
    })}
  </section>;
}
function GoalDialog({ api, workspaceId, item, close, done }: Props & Callbacks & { item: Goal }) {
  const state = useResource(workspaceId, 'goal:' + item.id, async signal => {
    const goal = await api.query('getOperatingGoal', { path: { goalId: item.id } }, signal);
    if (goal.workspaceId !== workspaceId || goal.id !== item.id || goal.tenantId !== item.tenantId)
      throw new EnterpriseApiFailure({ status: 403, code: 'OBJECT_SCOPE_MISMATCH' });
    return goal;
  });
  const [confirmed, setConfirmed] = useState('');
  const [attemptId, setAttempt] = useState('');
  const [control, setControl] = useState<'pause' | 'resume' | 'cancel'>();
  const authorize = useMutation(api, 'authorizeOperatingGoal', () => done('授权已确认'));
  const change = useMutation(api, 'controlOperatingGoal', () => done('已提交处理决定'));
  const goal = state.data, attempt = goal?.attempts.find(value => value.id === attemptId);
  const busy = authorize.busy || change.busy;
  const key = goal ? goal.scopeDigest + ':' + goal.streamVersion : '';
  return <Dialog title="经营目标" onClose={close} busy={busy} wide>
    {state.status === 'loading' && <LoadingState />}
    {state.status === 'error' && <ErrorNotice error={state.error} onRetry={state.reload} />}
    {goal && <div className="mn-work-detail">
      <h2>{goal.spec.title}</h2><p>{goal.spec.message}</p>
      <dl className="mn-details">
        <Detail label="当前进度">{goal.paused ? '已暂停' : statusLabel(goal.status)} · 第 {goal.streamVersion} 版</Detail>
        <Detail label="截止时间">{formatDate(goal.spec.budget.deadline)}</Detail>
        <Detail label="预算上限">{formatMoney(goal.spec.budget.maxCostMinor)} · {goal.spec.budget.maxTokens} Token</Detail>
        <Detail label="可用能力">{goal.spec.capabilityIds.map(labelFor).join('、')}</Detail>
        <Detail label="模型配置">{goal.spec.modelBindingIds.join('、') || '不使用模型'}</Detail>
      </dl>
      <h3>授权来源与字段</h3>
      {goal.spec.sources.map(source => <p key={source.reference.digest}>{sourceName(source.reference)} · {source.fields.map(name => FIELD_LABELS[name] ?? name).join('、')}</p>)}
      <h3>验收要求</h3><ul>{goal.spec.acceptanceCriteria.map((text, index) => <li key={index}>{text}</li>)}</ul>
      {goal.attention && <p role="status">需要人工处理 · {goal.attention.code}</p>}
      <Plan goal={goal} />
      {goal.attempts.length > 0 && <section><h3>执行记录</h3>
        {goal.attempts.map(row => <p key={row.id}>第 {row.planRevision} 版 · {row.nodeId === 'restricted' ? '受限步骤' : row.nodeId} · {statusLabel(row.status)}
          {row.nodeId !== 'restricted' && row.status === 'completed' && <button className="mn-link-button" onClick={() => setAttempt(row.id)}>查看结果</button>}</p>)}
        {attempt && <Report {...{ api, workspaceId, goal, attempt }} />}</section>}
      {goal.status === 'awaiting_authorization' && !goal.paused && !goal.cancelRequested && !change.uncertain && <section className="mn-work-confirm">
        <label><input type="checkbox" checked={confirmed === key} disabled={busy || authorize.uncertain} onChange={e => setConfirmed(e.target.checked ? key : '')} />已核对来源、预算和执行范围</label>
        <button className="mn-button" disabled={busy || (!authorize.uncertain && confirmed !== key)} onClick={() => authorize.submit({ path: { goalId: goal.id },
          body: { expectedStreamVersion: goal.streamVersion, scopeDigest: goal.scopeDigest } })}>{authorize.uncertain ? '按原请求核对' : '确认授权'}</button>
      </section>}
      {!authorize.uncertain && !goal.cancelRequested && !['cancelled', 'completed'].includes(goal.status) && <div className="mn-detail-actions">
        {(['pause', 'resume', 'cancel'] as const).filter(cmd => change.uncertain ? cmd === control :
          cmd === 'cancel' || goal.status !== 'awaiting_authorization' && (goal.paused ? cmd === 'resume' : cmd === 'pause')).map(cmd =>
          <button className="mn-button-secondary" key={cmd} disabled={busy} onClick={() => {
            if (cmd === 'cancel' && !change.uncertain && !window.confirm('确认取消此目标？已执行的业务操作仍会保留。')) return;
            setControl(cmd);
            void change.submit({ path: { goalId: goal.id }, body: { expectedStreamVersion: goal.streamVersion, command: cmd } });
          }}>{change.uncertain ? '按原请求核对' : ({ pause: '暂停执行', resume: '恢复执行', cancel: '取消目标' })[cmd]}</button>)}
      </div>}
      {(authorize.error || change.error) !== undefined && <ErrorNotice error={authorize.error ?? change.error} />}
    </div>}
  </Dialog>;
}

function ActionDialog({ api, workspaceId, row, close, done }: Props & Callbacks & { row: Row }) {
  const state = useResource(workspaceId, 'action:' + row.id, async signal => {
    const path = { actionId: row.id };
    const detail = await api.query('getEnterpriseAction', { path }, signal);
    const { action, approval } = detail;
    const conflict = () => new EnterpriseApiFailure({ status: 409, code: 'SOURCE_VERSION_CONFLICT' });
    if (action.workspaceId !== workspaceId || action.id !== row.id || action.streamVersion !== row.streamVersion ||
        action.provider !== row.provider || action.action !== row.action || action.status !== row.status) throw conflict();
    if (action.status !== 'awaiting_approval' || !approval?.canDecide || !row.canDecide) return { detail };
    const preview = await api.query('previewEnterpriseProviderAction', { path }, signal);
    if (!matchPreview(action, approval, preview)) throw conflict();
    const ref = action.target;
    if (ref.tenantId !== action.tenantId || ref.workspaceId !== workspaceId) throw conflict();
    let name: string;
    if ('provider' in ref) {
      const snapshot = await api.query('readEnterpriseProviderSnapshot', { path: { workspaceId }, body: ref }, signal);
      if (!sameSource(ref, snapshot.objectRef)) throw conflict();
      const source = await api.query('readEnterpriseProviderContent', { path: { workspaceId }, body: { reference: snapshot.protectedContentRef } }, signal);
      if (!sameSource(source.reference, ref)) throw conflict();
      name = objectTitle(source);
    } else {
      const source = await api.query('getBusinessObjectVersion', { path: { workspaceId, objectType: ref.objectType,
        objectId: ref.objectId, streamVersion: String(ref.streamVersion) } }, signal);
      if (!sameSource(source.reference, ref)) throw conflict();
      name = objectTitle(source);
    }
    return { detail, preview, name };
  });
  const [confirmed, setConfirmed] = useState('');
  const [choice, setChoice] = useState<'approve_once' | 'deny'>();
  const decide = useMutation(api, 'decideEnterpriseExecutionApproval', () => done(choice === 'deny' ? '已拒绝本次执行' : '已批准本次执行'));
  const cancel = useMutation(api, 'cancelEnterpriseAction', () => done('已提交取消请求'));
  const verify = useMutation(api, 'reconcileEnterpriseAction', value => done(receiptState(value)));
  const { detail, preview } = state.data ?? {};
  const { action, approval, receipt } = detail ?? {};
  const request = preview?.request;
  const busy = decide.busy || cancel.busy || verify.busy;
  const error = decide.error ?? cancel.error ?? verify.error;
  const input = { path: { actionId: row.id }, body: { expectedStreamVersion: row.streamVersion } };
  const key = approval ? approval.actionDigest + ':' + approval.streamVersion : '';
  return <Dialog title="执行详情" onClose={close} busy={busy} wide>
    {state.status === 'loading' && <LoadingState />}
    {state.status === 'error' && <ErrorNotice error={state.error} onRetry={state.reload} />}
    {detail && action && <div className="mn-work-detail">
      <h2>{actions[action.action]}</h2>
      <dl className="mn-details">
        <Detail label="负责系统">{action.provider === 'sales' ? 'Sales' : '木牛'}</Detail>
        <Detail label="当前进度">{receiptState(detail)}</Detail>
        <Detail label="目标记录">{state.data?.name && <strong>{state.data.name}<br /></strong>}{sourceName(action.target)}</Detail>
        <Detail label="有效期至">{formatDate(action.expiresAt)}</Detail>
        {approval && <Detail label="发起人">{approval.initiatedByPrincipalId}</Detail>}
        {approval && <Detail label="执行批准">{({ pending: '待批准', approved_once: '已批准一次', denied: '已拒绝', expired: '已过期' })[approval.status]}</Detail>}
        {action.businessApprovalRef && <Detail label="业务批准记录">{action.businessApprovalRef}</Detail>}
        {receipt && <Detail label="回执时间">{formatDate(receipt.receivedAt)}</Detail>}
        {receipt && <Detail label="回执编号">{receipt.id}</Detail>}
      </dl>
      {receipt?.status === 'succeeded' && <section><h3>结果依据</h3>{receipt.evidenceRefs.map(ref =>
        <p key={ref.id}>{'paragraph' in ref.locator ? ref.locator.paragraph : '业务事实'} · 第 {ref.sourceVersion} 版</p>)}</section>}
      {request && <section className="mn-work-report"><h3>本次执行内容</h3>
        {request.action === 'create_followup_task' && <><p>{request.input.title}</p>{request.input.description && <p>{request.input.description}</p>}<p>跟进时间 {formatDate(request.input.dueAt)}</p></>}
        {request.action === 'update_followup_date' && <p>调整至 {formatDate(request.input.nextFollowupAt)}</p>}
        {request.action === 'issue_quote_package' && <p>生成 {request.input.format.toUpperCase()} 文件。客户接受仍需单独登记。</p>}
      </section>}
      {request && approval?.canDecide && approval.status === 'pending' && !cancel.uncertain && <section className="mn-work-confirm">
        <label><input type="checkbox" checked={confirmed === key} disabled={busy || decide.uncertain} onChange={e => setConfirmed(e.target.checked ? key : '')} />已核对本次动作和目标版本</label>
        {(['approve_once', 'deny'] as const).filter(decision => !decide.uncertain || decision === choice).map(decision =>
          <button key={decision} className={decision === 'deny' ? 'mn-button-secondary' : 'mn-button'}
            disabled={busy || !decide.uncertain && (confirmed !== key || Date.parse(approval.validUntil) <= Date.now())}
            onClick={() => { setChoice(decision); void decide.submit(changeInput(approval, decision)); }}>
            {decide.uncertain ? '按原请求核对' : decision === 'deny' ? '拒绝本次执行' : '批准本次执行'}</button>)}
      </section>}
      {row.status === 'needs_reconciliation' && <section className="mn-work-confirm"><p>执行结果暂时未知。核对只查询原回执，不会再次发起动作。</p>
        {row.canReconcile && <button className="mn-button" disabled={busy} onClick={() => verify.submit(input)}>核对原回执</button>}</section>}
      {row.canCancel && !decide.uncertain && <button className="mn-button-secondary" disabled={busy} onClick={() => {
        if (cancel.uncertain || window.confirm('确认请求取消？已提交的外部操作仍需核对回执。')) void cancel.submit(input);
      }}>{cancel.uncertain ? '按原请求核对' : '请求取消'}</button>}
      {error !== undefined && <ErrorNotice error={error} />}
    </div>}
  </Dialog>;
}
