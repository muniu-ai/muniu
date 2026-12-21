// SPDX-License-Identifier: Apache-2.0
import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { EnterpriseBrowserClient } from './client.js';
import type { Workspace } from './business-page.js';
import { BusinessFields, OBJECT_LABELS, objectTitle } from './business-fields.js';
import { Dialog, EmptyState, ErrorNotice, LoadingState, PageHeading, useResource } from './components.js';
import { businessDate, formatDate, formatMoney } from './format.js';
import { BUSINESS_GROUPS } from './navigation-state.js';
import { linkedLabel, quoteApprovalId, readSalesPage, salesResponsibilities, salesSource, type SalesRecord, type SalesAction } from './sales-reader.js';
import { useMutation } from './use-mutation.js';
import { actions } from './attention-model.js';

type Props = { api: EnterpriseBrowserClient; workspace: Workspace };
const labels: Record<string, string> = { name: '名称', title: '标题', unit: '单位', nextStep: '下一步', nextFollowupAt: '跟进时间',
  dueDate: '到期日', businessDate: '业务日期', totalCents: '合计金额', amountCents: '金额', subtotalCents: '折前合计',
  discountCents: '固定优惠', discountBps: '优惠比例', unitPriceCents: '单价', scope: '服务范围', terms: '报价条款',
  status: '状态', validUntil: '有效期至', paidCents: '已付金额', activatedAt: '生效时间' };
const statusLabels: Record<string, string> = { active: '有效', approved: '已批准', draft: '草稿', confirmed: '已确认',
  accepted: '已接受', open: '跟进中', cancelled: '已取消', inactive: '停用', superseded: '已替代' };
function display(name: string, value: unknown) {
  if (name.endsWith('Cents')) return formatMoney(value);
  if (name === 'discountBps' && typeof value === 'number') return (value / 100) + '%';
  if (name.endsWith('At') || name.endsWith('Date') || name === 'validUntil') return formatDate(value);
  if (name === 'status') return statusLabels[String(value)] ?? '请查阅原记录';
  return String(value);
}

function SalesDetail({ api, workspace, record, onClose, saved }: Props & { record: SalesRecord; onClose: () => void; saved: () => void }) {
  const { reference: ref, values } = record;
  const path = { workspaceId: workspace.id };
  const config = useResource(workspace.id, 'sales-actions', signal => api.query('getExecutionConfiguration', { path }, signal));
  const [title, setTitle] = useState(''), [when, setWhen] = useState(''), [role, setRole] = useState('');
  const [format, setFormat] = useState<'pdf' | 'docx' | 'xlsx'>('pdf');
  const [task, setTask] = useState<SalesAction>();
  const mutation = useMutation(api, 'createEnterpriseProviderAction', saved);
  const approval = quoteApprovalId(values);
  const allowed: SalesAction[] = ['customer', 'opportunity'].includes(ref.objectType) ? ['create_followup_task', 'update_followup_date']
    : ref.objectType === 'quote_version' && approval ? ['issue_quote_package'] : [];
  const roles = (action: SalesAction) => config.data ? salesResponsibilities(config.data, ref.objectType, action) : [];
  const choices = allowed.filter(action => roles(action).length);
  const action = task ?? choices[0], candidates = action ? roles(action) : [];
  const responsibilityId = role || (candidates.length === 1 ? candidates[0]! : '');
  return <Dialog title={objectTitle(record)} description={'Sales · ' + (OBJECT_LABELS[ref.objectType] ?? '记录') + ' · 第 ' + ('sourceVersion' in ref ? ref.sourceVersion : '') + ' 版'}
    onClose={onClose} busy={mutation.busy}>
    <dl className="mn-details">{Object.entries(values).filter(([key, value]) => Object.hasOwn(labels, key)
      && (typeof value === 'number' || typeof value === 'string')).map(([key, value]) =>
      <div className="mn-detail-pair" key={key}><dt>{labels[key]}</dt><dd>{display(key, value)}</dd></div>)}</dl>
    {'provider' in ref && ref.provider === 'sales' && ref.objectType === 'order' && values.status === 'active' &&
      <OrderBalance api={api} workspace={workspace} reference={{ ...ref, objectType: 'order', provider: 'sales' }} />}
    {config.status === 'error' && <ErrorNotice error={config.error} onRetry={config.reload} />}
    {action && <form className="mn-form" onSubmit={event => {
      event.preventDefault();
      if (!candidates.includes(responsibilityId) || !choices.includes(action)) return;
      const common = { target: ref, responsibilityId, expiresAt: new Date(Date.now() + 3600000).toISOString() };
      if (action === 'issue_quote_package') {
        if (approval) void mutation.submit({ path, body: { ...common, action, businessApprovalRef: approval, input: { format } } });
        return;
      }
      const date = new Date(when + ':00+08:00');
      if (!Number.isFinite(date.getTime())) return;
      void mutation.submit({ path, body: action === 'create_followup_task'
        ? { ...common, action, input: { title: title.trim(), dueAt: date.toISOString() } }
        : { ...common, action, input: { nextFollowupAt: date.toISOString() } } });
    }}>
      <fieldset className="mn-form-fields" disabled={mutation.busy || mutation.uncertain}>
        <label>本次动作<select value={action} onChange={e => { setTask(e.target.value as SalesAction); setRole(''); }}>
          {choices.map(choice => <option key={choice} value={choice}>{actions[choice]}</option>)}</select></label>
        {candidates.length > 1 && <label>执行职责<select required value={role} onChange={e => setRole(e.target.value)}>
          <option value="">选择职责</option>{candidates.map(id => <option key={id}>{id}</option>)}</select></label>}
        {action === 'create_followup_task' && <label>跟进事项<input required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></label>}
        {action === 'issue_quote_package' ? <label>报价文件格式<select value={format} onChange={e => setFormat(e.target.value as typeof format)}>
          <option value="pdf">PDF</option><option value="docx">Word</option><option value="xlsx">Excel</option></select></label>
          : <label>计划跟进时间<input required type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} /></label>}
        <p className="mn-small mn-muted">按北京时间保存。审批有效期为一小时。批准后由 Sales 执行。</p>
      </fieldset>
      {mutation.error !== undefined && <ErrorNotice error={mutation.error} />}
      <div className="mn-form-footer"><button className="mn-button" disabled={mutation.busy || !responsibilityId || action === 'create_followup_task' && !title.trim()}>
        {mutation.uncertain ? '按原请求核对' : '提交执行审批'}</button></div>
    </form>}
  </Dialog>;
}

function OrderBalance({ api, workspace, reference }: Props & { reference: import('@mn/contracts').EnterpriseContractTypes['EnterpriseSalesOrderBalanceQuery']['reference'] }) {
  const [asOfDate, setDate] = useState('');
  const state = useResource(workspace.id, 'balance:' + reference.digest + ':' + asOfDate, signal => asOfDate
    ? api.query('readEnterpriseSalesOrderBalance', { path: { workspaceId: workspace.id }, body: { reference, asOfDate } }, signal)
    : Promise.resolve(undefined));
  return <section className="mn-work-report">
    <h3>订单收款核对</h3>
    <label>截止日期 <input type="date" max={businessDate()} value={asOfDate} onChange={event => setDate(event.target.value)} /></label>
    {state.status === 'error' && <ErrorNotice error={state.error} onRetry={state.reload} />}
    {state.status === 'loading' && asOfDate && <LoadingState />}
    {state.data && <BusinessFields objectType="business_review" values={{ financialMetrics: state.data.values }} readableFields={['financialMetrics']} />}
  </section>;
}

type PageProps = Props & { group: keyof typeof BUSINESS_GROUPS; type: string; onTypeChange: (type: string) => void };
const pageLabels = { sales: '客户与销售', finance: '资金与复盘', delivery: '项目与交付' };
function Tabs({ group, type, onTypeChange }: PageProps) {
  return <div className="mn-tabs" role="tablist" aria-label="业务分类">{BUSINESS_GROUPS[group].map(key =>
    <button key={key} className="mn-tab" role="tab" type="button" aria-selected={key === type} onClick={() => onTypeChange(key)}>{OBJECT_LABELS[key]}</button>)}</div>;
}
function LinkedRecords(props: PageProps) {
  const { api, workspace, type, group } = props;
  const [selected, setSelected] = useState<string>();
  const records = useResource(workspace.id, 'linked:' + type, signal =>
    api.query('listBusinessObjects', { path: { workspaceId: workspace.id, objectType: type } }, signal));
  const current = records.data?.find(value => value.reference.objectId === selected);
  return <>
    <PageHeading title={pageLabels[group]} description="木牛保留交付与复盘记录，关联订单和资金权限由 Sales 核验。"
      action={<button className="mn-button-secondary" onClick={records.reload}><RefreshCw size={15} />刷新</button>} />
    <Tabs {...props} />
    <section className="mn-panel">
      {records.status === 'loading' && <LoadingState />}
      {records.status === 'error' && <ErrorNotice error={records.error} onRetry={records.reload} />}
      {records.data && (records.data.length === 0 ? <EmptyState title={'暂无可见的' + OBJECT_LABELS[type]} detail="请核对项目分工与关联订单权限。" /> :
        <div className="mn-table-wrap"><table className="mn-table"><thead><tr><th>{OBJECT_LABELS[type]}</th><th>记录版本</th><th>记录日期</th></tr></thead>
          <tbody>{records.data.map(item => <tr key={item.reference.objectId}><td>
            <button className="mn-link-button" onClick={() => setSelected(item.reference.objectId)}>{linkedLabel(objectTitle(item), item.reference.objectId, item.values)}</button>
          </td><td>{item.reference.streamVersion}</td><td>{formatDate(item.values.createdAt)}</td></tr>)}</tbody></table></div>)}
    </section>
    {current && <Dialog title={objectTitle(current)} onClose={() => setSelected(undefined)} wide>
      <BusinessFields objectType={type} values={current.values} readableFields={Object.keys(current.values)} />
    </Dialog>}
  </>;
}
export function SalesPage(props: PageProps) {
  const source = salesSource(props.type);
  if (source === 'linked') return <LinkedRecords {...props} />;
  if (source === 'unavailable') return <><PageHeading title={pageLabels[props.group]} description="当前主体连接 Sales。" />
    <Tabs {...props} /><EmptyState title="此类变更暂未开放浏览" detail="请在原负责系统中核对变更记录。" unavailable /></>;
  return <NativeRecords {...props} />;
}

function NativeRecords({ api, workspace, group, type, onTypeChange }: PageProps) {
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>();
  const [saved, setSaved] = useState(false);
  const page = useResource(workspace.id, 'sales:' + type + ':' + (cursor ?? ''), signal => readSalesPage(api, workspace.id, type, cursor, signal));
  const name = OBJECT_LABELS[type] ?? '业务记录';
  const record = page.data?.rows.find(item => item.reference.objectId === selected);
  return <>
    <PageHeading title={pageLabels[group]}
      description="Sales 变更记录按原始版本展示，仅含当前获准查看的内容。"
      action={<button className="mn-button-secondary" onClick={() => { setSelected(undefined); if (cursor) setCursor(null); else page.reload(); }}><RefreshCw size={15} />刷新</button>} />
    <Tabs {...{ api, workspace, group, type, onTypeChange }} />
    {saved && <p role="status" className="mn-work-notice">已提交执行审批</p>}
    <section className="mn-panel">
      {page.status === 'loading' && <LoadingState />}
      {page.status === 'error' && <ErrorNotice error={page.error} onRetry={page.reload} />}
      {page.data && (page.data.rows.length === 0 ? <EmptyState title={'本页没有可见的' + name} detail="可以刷新或继续查看其他变更。" /> :
        <div className="mn-table-wrap"><table className="mn-table"><thead><tr><th>{name}</th><th>原记录版本</th><th>读取时间</th></tr></thead>
        <tbody>{page.data.rows.map(item => <tr key={item.reference.objectId}><td>
          <button className="mn-link-button" onClick={() => { setSelected(item.reference.objectId); setSaved(false); }}>{objectTitle(item)}</button>
          </td><td>{'sourceVersion' in item.reference && item.reference.sourceVersion}</td>
          <td>{'observedAt' in item.reference && formatDate(item.reference.observedAt)}</td></tr>)}</tbody></table></div>)}
      {page.data?.next && <div className="mn-form-footer"><button className="mn-button-secondary" onClick={() => { setSelected(undefined); setCursor(page.data!.next); }}>下一页变更</button></div>}
    </section>
    {record && <SalesDetail key={record.reference.digest} {...{ api, workspace, record }} onClose={() => setSelected(undefined)} saved={() => { setSelected(undefined); setSaved(true); page.reload(); }} />}
  </>;
}
