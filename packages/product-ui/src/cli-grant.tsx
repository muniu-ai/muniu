// SPDX-License-Identifier: Apache-2.0
import { useState } from 'react';
import { Terminal } from 'lucide-react';
import type { EnterpriseContractTypes } from '@mn/contracts';
import type { EnterpriseBrowserClient, EnterpriseSession } from './client.js';
import { Dialog, ErrorNotice } from './components.js';
import { formatDate } from './format.js';
import { useMutation } from './use-mutation.js';

export function CliGrantButton({ api, session, disabled }: { api: EnterpriseBrowserClient; session: EnterpriseSession; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" aria-label="命令行授权" title="命令行授权" className="mn-icon-button" disabled={disabled} onClick={() => setOpen(true)}>
      <Terminal size={17} aria-hidden="true" />
    </button>
    {open && <CliGrantDialog api={api} session={session} close={() => setOpen(false)} />}
  </>;
}
function CliGrantDialog({ api, session, close }: { api: EnterpriseBrowserClient; session: EnterpriseSession; close: () => void }) {
  const [code, setCode] = useState(''), [manage, setManage] = useState(false), [confirmed, setConfirmed] = useState(false);
  const [grant, setGrant] = useState<EnterpriseContractTypes['EnterpriseCliGrantView']>();
  const mutation = useMutation(api, 'createEnterpriseCliGrant', result => { setCode(''); setGrant(result); });
  const valid = /^[a-f0-9]{64}$/u.test(code);
  return <Dialog title="命令行授权" busy={mutation.busy} onClose={close}>
    <div className="mn-cli-grant">
      {grant ? <section role="status">
        <h3>命令行已授权</h3>
        <p>{grant.access === 'inspect' ? '仅允许查询' : '允许查询、管理和提交请求'}，权限限于当前账号。</p>
        <p>有效期至 {formatDate(grant.expiresAt)}。退出当前工作台或在命令行执行退出即可撤销。</p>
      </section> : <form className="mn-form" onSubmit={event => {
        event.preventDefault();
        if (valid && confirmed) void mutation.submit({ body: { challenge: code, access: manage ? 'manage' : 'inspect' } });
      }}>
        <p>当前账号 <strong>{session.displayName}</strong> · 企业编号 <strong>{session.tenantId}</strong></p>
        <p>仅授权自己控制的设备。请在本机运行 <code>mn enterprise login</code>，只填写本机生成的配对码，切勿使用他人发来的配对码。</p>
        <fieldset className="mn-form-fields" disabled={mutation.busy || mutation.uncertain}>
          <label>本机配对码<input value={code} onChange={event => { setCode(event.target.value.trim()); setConfirmed(false); }}
            autoComplete="off" spellCheck={false} required placeholder="粘贴 64 位配对码" /></label>
          <label className="mn-checkbox"><input type="checkbox" checked={manage} onChange={event => { setManage(event.target.checked); setConfirmed(false); }} />允许管理和提交请求</label>
          <p>{manage ? '在当前权限内，可建立经营主体、启停成员、控制目标和提交经营请求。不能代替人员批准动作。'
            : '仅允许在当前权限内查询成员、经营主体、额度、工作流程、待办、目标与订单余额。'}</p>
          <p>授权最长 15 分钟。退出当前工作台后立即失效。</p>
          <label className="mn-checkbox"><input type="checkbox" checked={confirmed} disabled={!valid}
            onChange={event => setConfirmed(event.target.checked)} />我已核对本机命令行生成的配对码</label>
        </fieldset>
        {mutation.error !== undefined && <ErrorNotice error={mutation.error} />}
        <div className="mn-form-footer"><button className="mn-button" disabled={mutation.busy || !valid || !confirmed}>
          {mutation.uncertain ? '按原请求核对' : '确认授权'}
        </button></div>
      </form>}
    </div>
  </Dialog>;
}
