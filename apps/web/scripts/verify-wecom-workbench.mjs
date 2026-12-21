// SPDX-License-Identifier: Apache-2.0
// All accounts, messages and acknowledgements are synthetic. No external socket or send.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { wecomReceiptAudit } from '../../../scripts/lib/wecom-receipt-audit.mjs';
import { canonicalManifestPayload } from '../../../scripts/industry-delivery-release-gate.mjs';
import { chromium } from 'playwright-core';
import { noticeBrowser } from '../../host/dist-test/test/fixtures/notice-browser.js';

const webRoot = fileURLToPath(new URL('../dist', import.meta.url));
const screenshotRoot = process.env.MN_NOTICE_SCREENSHOTS;
const cleanups = [], errors = [];
const hidden = /group-only|wx-sales|SYNTHETIC_PRIVATE_TEXT|567890|reference-a|message-id|corp-a|bot-a/u;
let browser, page, context, stage = 'setup';
const capture = async name => {
  assert.doesNotMatch(await page.locator('body').innerText(), hidden);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  if (screenshotRoot) {
    await mkdir(screenshotRoot, { recursive: true, mode: 0o700 });
    await page.screenshot({ path: join(screenshotRoot, name + '.png'), animations: 'disabled' });
  }
};
const button = name => page.getByRole('button', { name, exact: true });
async function login(f, label, mobile = false) {
  stage = 'login';
  await context?.close();
  context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1260, height: 875 } });
  page = await context.newPage();
  page.setDefaultTimeout(8000);
  // The frozen synthetic company clock is shared by the browser and Host.
  await page.clock.setFixedTime(new Date(f.now()));
  page.on('pageerror', () => errors.push('page'));
  page.on('request', request => {
    const url = new URL(request.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) errors.push('external-request');
    if (url.pathname.includes('/wecom-notices') && request.method() === 'POST') {
      const body = JSON.parse(request.postData());
      if (Object.keys(body).some(key => !['digest','expectedStreamVersion','expectedGoalVersion','decision'].includes(key))) errors.push('unexpected-field');
      if (!request.headers()['idempotency-key'] || !request.headers()['x-csrf-token']) errors.push('protection');
    }
  });
  await page.goto(f.origin);
  await page.getByRole('link', { name: '合成验收企业' }).click();
  await button(label).click();
  await button('待我处理').click();
  await page.getByRole('heading', { name: '待我处理', exact: true }).waitFor();
}
const setup = (options = {}) => noticeBrowser({ after: callback => cleanups.unshift(callback) }, { webRoot, ...options });
async function details() {
  await button('企业微信通知').first().click();
  await page.getByRole('dialog', { name: '企业微信通知' }).waitFor();
}
const text = label => page.getByText(label, { exact: true }).first().waitFor();
async function approve(f) {
  await login(f, '经办成员');
  stage = 'candidate';
  await details();
  await button('准备通知').click();
  stage = 'preview';
  await button('批准发送').waitFor();
  assert.equal(await button('批准发送').isEnabled(), false);
  await text('原企业微信群');
  await page.getByText('接收时间', { exact: true }).waitFor();
  await page.getByRole('checkbox').focus();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);
  await button('刷新').click();
  await details();
  await button('批准发送').waitFor();
  assert.equal(await button('批准发送').isEnabled(), false);
  await capture('approval');
  const current = await f.notices.inbox(f.owner, f.workspace.id);
  assert.equal(current.items[0].status, 'awaiting_approval');
  await page.getByRole('checkbox').check();
  await button('批准发送').click();
  await text('通知已批准，等待渠道发送。');
  assert.equal(f.sent(), 0);
  return current.items[0].id;
}
try {
  browser = await chromium.launch({ headless: true, chromiumSandbox: true,
    ...(process.env.GITHUB_ACTIONS === 'true' && process.platform === 'linux' ? { executablePath: '/usr/bin/google-chrome' } : {}),
    args: ['--disable-gpu', '--renderer-process-limit=2', '--js-flags=--max-old-space-size=128'] });
  const auditRoot = await mkdtemp(join(tmpdir(), 'mn-verified-audit-'));
  cleanups.push(() => rm(auditRoot, { recursive: true, force: true }));
  const directory = join(auditRoot, 'archive'), trustedKeysFile = join(auditRoot, 'keys.json');
  await mkdir(directory);
  const keys = generateKeyPairSync('ed25519');
  await writeFile(trustedKeysFile, JSON.stringify({ keys: [{ keyId: 'workbench-test', revoked: false, algorithm: 'Ed25519',
    publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }) }] }));
  const f = await setup({ receiptReader: wecomReceiptAudit({ directory, trustedKeysFile }) });
  await login(f, '其他成员');
  stage = 'unrelated';
  await page.getByRole('group', { name: '事项状态' }).waitFor();
  assert.equal(await button('企业微信通知').count(), 0);
  const id = await approve(f);
  stage = 'receipt-lost';
  await f.deliver(id);
  await button('刷新').click();
  await details();
  await text('请由企业管理员核对原回执。');
  assert.equal(await button('核对原回执').count(), 0);
  await login(f, '核对管理员', true);
  stage = 'receipt-review';
  await details(); await button('核对原回执').waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('检查商机'));
  await capture('audit-mobile');
  await button('核对原回执').click();
  await text('未取得匹配的可信回执，通知仍待核对。请勿重新发送。');
  assert.equal(f.audit.calls, 1);
  assert.equal(f.sent(), 1);
  const { tenantId, workspaceId, connectionId, operationKey, digest } = await f.store.transact('tenant',
    tx => tx.getProjection('wecom.notice', id));
  const evidence = Buffer.from('synthetic-independent-receipt');
  const report = { schemaVersion: 1, kind: 'wecom_notice_receipt', tenantId, workspaceId, connectionId,
    operationKey, digest, observedAt: new Date().toISOString(), outcome: 'accepted_by_channel',
    evidenceDigest: createHash('sha256').update(evidence).digest('hex') };
  const signature = { keyId: 'workbench-test', algorithm: 'Ed25519',
    value: sign(null, canonicalManifestPayload(report), keys.privateKey).toString('base64') };
  await writeFile(join(directory, operationKey + '.receipt'), evidence);
  await writeFile(join(directory, operationKey + '.json'), JSON.stringify({ ...report, signature }));
  await button('核对原回执').click();
  await text('已核对原回执，渠道已接受通知。');
  await details();
  await text('渠道已接受');
  assert.equal(await button('核对原回执').count(), 0);
  assert.equal(f.sent(), 1);
  assert.equal(f.audit.calls, 2);
  await login(f, '经办成员');
  stage = 'verified';
  await details();
  await text('渠道已接受');
  await page.getByText('核对完整标识与摘要').click();
  await text(report.evidenceDigest);
  await capture('verified');
  const declined = await setup();
  await login(declined, '经办成员', true);
  stage = 'decline';
  await details(); await button('准备通知').click();
  await capture('approval-mobile');
  await button('拒绝发送').click();
  await text('已拒绝发送，未创建发送任务。');
  assert.equal(declined.sent(), 0);
  const noAudit = await setup({ noAudit: true });
  const missing = await approve(noAudit);
  await noAudit.deliver(missing);
  await login(noAudit, '核对管理员');
  stage = 'no-audit';
  await details();
  await text('尚未配置独立回执来源。请保留原操作，待接入后再核对。');
  assert.equal(await button('核对原回执').count(), 0);
  assert.equal(noAudit.sent(), 1);
  const stale = await setup();
  await login(stale, '经办成员');
  stage = 'stale-decision';
  await details();
  await button('准备通知').click();
  await page.getByRole('checkbox').check();
  await stale.goals.control(stale.owner, stale.goal.id, stale.goal.streamVersion, 'pause', 'pause-ui');
  await button('批准发送').click();
  await text('经营目标已变化，旧审批已失效。请刷新原记录。');
  await button('刷新原记录').click();
  await text('审批已失效');
  assert.equal(await button('批准发送').count(), 0);
  assert.equal(stale.sent(), 0);
  assert.deepEqual(errors, []);
  console.log('WeCom workbench checks passed: scoped list, decision, rejection, duplicate prevention, audit, mobile and privacy');
} catch (error) {
  console.error('Workbench check failed', stage, error.name, error.stack?.match(/verify-wecom-workbench\.mjs:(\d+)/u)?.[1]);
  if (screenshotRoot && page && !page.isClosed()) await capture('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  await context?.close();
  await browser?.close();
  for (const cleanup of cleanups) await cleanup();
}
