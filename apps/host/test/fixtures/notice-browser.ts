// SPDX-License-Identifier: Apache-2.0
import type test from 'node:test';
import { createServer } from 'node:net';
import { createTestOidcIssuer } from './enterprise-oidc-issuer.js';
import { noticeFixture } from './enterprise-notices.js';
import { createEnterpriseHost } from '../../src/enterprise-host.js';
import { EnterpriseExecutionRuntime } from '../../src/enterprise-execution-runtime.js';
import { EnterpriseWecomNotices, wecomNoticeKind, type WecomReceiptReader } from '../../src/enterprise-wecom-notices.js';

export async function noticeBrowser(t: Pick<test.TestContext, 'after'>, options: {
  webRoot?: string; receiptReader?: WecomReceiptReader; noAudit?: boolean; notification?: 'source' | 'none'; disabled?: boolean;
} = {}) {
  const reserve = createServer();
  await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const bound = reserve.address();
  if (!bound || typeof bound === 'string') throw new Error('TEST_PORT');
  const { port } = bound;
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const origin = 'http://127.0.0.1:' + port;
  const issuer = await createTestOidcIssuer({ browser: { redirectUris: [origin + '/v2/auth/callback'],
    accounts: [{ subject: 'sales', label: '经办成员' }, { subject: 'admin', label: '核对管理员' },
      { subject: 'manager', label: '其他成员' }] } });
  t.after(() => issuer.close());
  const f = await noticeFixture(t, options.notification, issuer.issuer);
  const audit = { result: 'missing' as 'missing' | 'mismatch' | 'accepted_by_channel' | 'not_sent', calls: 0,
    beforeReturn: undefined as (() => Promise<void>) | undefined };
  const notices = new EnterpriseWecomNotices({ operating: f.operating, goals: f.goals, ingress: f.ingress,
    origin: 'https://suite.example.test', readVerifiedReceipt: options.noAudit ? undefined : async reference => {
      audit.calls++;
      if (options.receiptReader) return options.receiptReader(reference);
      await audit.beforeReturn?.();
      if (audit.result === 'missing') return undefined;
      if (audit.result === 'mismatch') return { ...reference, tenantId: 'other', outcome: 'not_sent', evidenceDigest: 'a'.repeat(64) };
      return { ...reference, outcome: audit.result, evidenceDigest: 'a'.repeat(64) };
    } });
  const runtime = new EnterpriseExecutionRuntime({ store: f.store, repository: f.repository, now: f.now,
    resolveProvider: async () => { throw new Error('NO_NETWORK'); },
    usageForReceipt: () => ({ tokens: 0, costMinorUnits: '0', currency: 'CNY' }) });
  const config = { origin, profile: 'development' as const, repository: f.repository, now: f.now, webRoot: options.webRoot,
    providers: { tenant: { issuer: issuer.issuer, clientId: 'muniu-fixture' } },
    loginOrganizations: [{ id: 'tenant', name: '合成验收企业' }],
    executionRuntime: runtime, goals: f.goals, operating: f.operating, wecom: f.registry, wecomIngress: f.ingress,
    wecomNotices: options.disabled ? undefined : notices };
  const host = createEnterpriseHost(config);
  await host.listen({ port, host: '127.0.0.1' });
  t.after(() => host.close());
  const path = '/v2/workspaces/' + f.workspace.id + '/wecom-notices';
  const browser = async (person: string) => {
    const login = await host.dispatch(new Request(origin + '/v2/auth/login?organizationId=tenant'));
    const callback = issuer.callback(login.headers.get('location')!, person);
    const result = await host.dispatch(new Request(callback, { headers: { cookie: login.headers.getSetCookie()[0]!.split(';')[0]! } }));
    const cookie = result.headers.getSetCookie().find(c => c.startsWith('mn-enterprise-dev-session='))!.split(';')[0]!;
    const view = await (await host.dispatch(new Request(origin + '/v2/auth/session', { headers: { cookie } }))).json() as any;
    let counter = 0;
    return (route = path, body?: unknown, key = person + '-' + ++counter, extra: Record<string, string> = {}) =>
      fetch(origin + route, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, origin,
        'X-CSRF-Token': view.data.csrfToken, 'content-type': 'application/json', ...(key && { 'Idempotency-Key': key }), ...extra },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };
  const kind = wecomNoticeKind('tenant', f.workspace.id, 'bot');
  let sent = 0;
  const deliver = async (id: string, success = false) => notices.dispatch('tenant', id, await f.claim(kind), f.lease, async packet => {
    sent++;
    return success ? { headers: packet.headers, errcode: 0 } : undefined;
  });
  return { ...f, host, notices, origin, path, audit, browser, deliver, sent: () => sent, kind };
}
