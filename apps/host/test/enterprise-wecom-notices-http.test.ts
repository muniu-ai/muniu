// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { noticeBrowser } from './fixtures/notice-browser.js';
const hidden = /SYNTHETIC_PRIVATE_TEXT|group-only|wx-sales|567890|reference-a|message-id|chatid|bot-a|corp-a|credentialRef/u;
async function read(response: Response, status = 200) {
  const text = await response.text();
  assert.doesNotMatch(text, hidden);
  const payload = JSON.parse(text);
  assert.equal(response.status, status, payload.code);
  return status === 200 ? payload.data : payload.code;
}

async function prepare(t: test.TestContext, noAudit = false) {
  const f = await noticeBrowser(t, { noAudit });
  const sender = await f.browser('sales'), admin = await f.browser('admin'), other = await f.browser('manager');
  const list = await read(await sender());
  assert.equal(list.items.length, 1);
  const row = list.items[0], route = f.path + '/' + row.id;
  assert.equal(row.status, 'candidate');
  assert.equal(row.goalTitle, f.goal.spec.title);
  assert.equal(row.destination, 'group');
  assert.equal(row.streamVersion, 0);
  assert.equal((await read(await admin())).items.length, 0);
  assert.equal((await read(await other())).items.length, 0);
  await read(await other(route), 404);
  const input = { expectedStreamVersion: 0, expectedGoalVersion: row.goalVersion, digest: row.digest };
  const created = await read(await sender(route + '/preparations', input, 'create'));
  assert.equal(created.status, 'awaiting_approval');
  assert.deepEqual(await read(await sender(route + '/preparations', input, 'create')), created);
  const detail = await read(await sender(route));
  assert.equal(detail.canDecide, true);
  assert.equal(detail.streamVersion, 1);
  assert.match(detail.content, /https:\/\/suite.example.test\/#attention/u);
  const approve = { expectedStreamVersion: 1, digest: detail.digest, decision: 'approve_once' };
  return { ...f, sender, adminRequest: admin, other, route, detail, approve };
}

test('S30 工作台只展示当前本人来源，拒绝越权、缺少幂等键、过期版本、篡改和伪造目的地', async t => {
  const f = await prepare(t), path = f.route + '/decisions';
  await read(await f.sender(path, f.approve, ''), 400);
  await read(await f.sender(path, f.approve, 'csrf', { 'X-CSRF-Token': 'incorrect' }), 403);
  await read(await f.sender(path, { ...f.approve, chatId: 'other' }), 400);
  await read(await f.sender(path, { ...f.approve, digest: 'e'.repeat(64) }), 409);
  await read(await f.sender(path, { ...f.approve, expectedStreamVersion: 2 }), 409);
  await read(await f.sender(path.replace(f.workspace.id, 'other'), f.approve), 404);
  await read(await f.adminRequest(path, f.approve), 404);
  assert.equal(await f.store.claimJob('none', f.now(), { kinds: [f.kind] }), undefined);
  const a = await read(await f.sender(path, f.approve, 'approve'));
  assert.equal(a.status, 'queued');
  assert.deepEqual(await read(await f.sender(path, f.approve, 'approve')), a);
  await read(await f.sender(path, { ...f.approve, decision: 'deny' }, 'approve'), 409);
  await read(await f.sender(path, f.approve, 'again'), 409);
  assert.equal(f.sent(), 0);
  await f.deliver(f.detail.id, true);
  assert.equal((await read(await f.sender(f.route))).status, 'accepted_by_channel');
  assert.equal(f.sent(), 1);
  assert.equal(await f.store.claimJob('none', f.now(), { kinds: [f.kind] }), undefined);
});
test('拒绝通知只结束本次审批，不产生 Job，也不能通过准备入口重新提交', async t => {
  const f = await prepare(t);
  const result = await read(await f.sender(f.route + '/decisions', { ...f.approve, decision: 'deny' }));
  assert.equal(result.status, 'declined');
  assert.equal((await read(await f.sender())).items[0].status, 'declined');
  await read(await f.sender(f.route + '/decisions', f.approve), 409);
  assert.equal(await f.store.claimJob('none', f.now(), { kinds: [f.kind] }), undefined);
});
test('S29 只有管理员可以核对原回执，未知和范围冲突保持待核对，成功重放不二次读取', async t => {
  const f = await prepare(t);
  await read(await f.sender(f.route + '/decisions', f.approve, 'approve'));
  const lost = await f.deliver(f.detail.id);
  const row = (await read(await f.adminRequest())).items[0];
  assert.equal(row.status, 'needs_reconciliation');
  assert.equal(row.canReconcile, true);
  assert.equal(row.goalTitle, null);
  assert.equal(row.destination, null);
  assert.equal(row.content, null);
  assert.equal((await read(await f.sender(f.route))).canReconcile, false);
  const path = f.route + '/reconciliations', body = { expectedStreamVersion: lost.streamVersion, digest: lost.digest };
  await read(await f.sender(path, body), 403);
  await read(await f.other(f.route), 404);
  await read(await f.adminRequest(path, { ...body, outcome: 'not_sent' }), 400);
  await read(await f.adminRequest(path, { ...body, expectedStreamVersion: 1 }), 409);
  assert.equal(f.audit.calls, 0);
  await read(await f.adminRequest(path, body), 409);
  f.audit.result = 'mismatch';
  await read(await f.adminRequest(path, body), 409);
  assert.equal((await read(await f.adminRequest(f.route))).status, 'needs_reconciliation');
  f.audit.result = 'accepted_by_channel';
  const result = await read(await f.adminRequest(path, body, 'review'));
  assert.equal(result.status, 'accepted_by_channel');
  assert.deepEqual(await read(await f.adminRequest(path, body, 'review')), result);
  assert.equal(f.audit.calls, 3);
  assert.equal((await read(await f.sender(f.route))).receiptDigest, 'a'.repeat(64));
  assert.equal(f.sent(), 1);
});
test('待核对项缺少独立凭证时关闭操作，不能手填结果', async t => {
  const f = await prepare(t, true);
  await read(await f.sender(f.route + '/decisions', f.approve));
  const lost = await f.deliver(f.detail.id);
  const row = await read(await f.adminRequest(f.route));
  assert.equal(row.canReconcile, false); assert.equal(row.auditAvailable, false);
  await read(await f.adminRequest(f.route + '/reconciliations', { expectedStreamVersion: lost.streamVersion, digest: lost.digest }), 503);
  assert.equal(f.sent(), 1);
});
test('来源资格、原目标版本或连接失效后，旧审批不能继续派发', async t => {
  const f = await prepare(t);
  await f.goals.control(f.owner, f.goal.id, f.goal.streamVersion, 'pause', 'pause-goal');
  const stale = await read(await f.sender(f.route));
  assert.equal(stale.canDecide, false);
  assert.equal(stale.content, null);
  await read(await f.sender(f.route + '/decisions', f.approve), 409);
  assert.equal(f.sent(), 0);
});
test('未启用通知服务和禁止来源通知时原工作台可用且没有候选', async t => {
  for (const options of [{ disabled: true }, { notification: 'none' as const }]) {
    const f = await noticeBrowser(t, options), sender = await f.browser('sales');
    assert.deepEqual((await read(await sender())).items, []);
    await read(await sender(f.path + '/' + 'a'.repeat(64)), options.disabled ? 503 : 404);
  }
});

test('连接租约到期不会拖垮待办列表，也不能用旧摘要批准', async t => {
  const f = await prepare(t);
  f.advance(new Date(Date.parse(f.now()) + 31000).toISOString());
  const list = await read(await f.sender());
  assert.equal(list.items[0].canDecide, false);
  assert.equal(list.items[0].content, null);
  await read(await f.sender(f.route + '/decisions', f.approve), 409);
  assert.equal(f.sent(), 0);
});
test('独立回执读取期间管理员被重绑，旧会话无权结算，核对仍可由当前管理员恢复', async t => {
  const f = await prepare(t);
  await read(await f.sender(f.route + '/decisions', f.approve));
  const lost = await f.deliver(f.detail.id);
  f.audit.result = 'not_sent';
  f.audit.beforeReturn = async () => {
    await f.identity.commandMember(f.admin, 'rotate-admin', 'admin', 1, { type: 'rebind', subject: 'replacement' });
  };
  await read(await f.adminRequest(f.route + '/reconciliations', { expectedStreamVersion: lost.streamVersion, digest: lost.digest }), 401);
  assert.equal((await read(await f.sender(f.route))).status, 'needs_reconciliation');
  assert.equal(f.sent(), 1);
});
test('过期审批显式停用，决定不得创建任务', async t => {
  const f = await prepare(t);
  f.advance(new Date(Date.parse(f.now()) + 901000).toISOString());
  const row = await read(await f.sender(f.route));
  assert.equal(row.expired, true);
  assert.equal(row.canDecide, false);
  await read(await f.sender(f.route + '/decisions', f.approve), 409);
  assert.equal(await f.store.claimJob('none', f.now(), { kinds: [f.kind] }), undefined);
});
