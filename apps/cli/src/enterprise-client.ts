// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { enterpriseRequest, parseEnterpriseContract, parseEnterpriseResponse,
  type EnterpriseApiInputs, type EnterpriseApiOutputs, type EnterpriseOperationId } from '@mn/contracts/enterprise-client';
import { enterpriseEndpoint } from './enterprise-doctor.js';

type SessionFile = { version: 1; origin: string; tenantId: string; token: string };
type Options = { positional: readonly string[]; flags: ReadonlyMap<string, string | true> };
type Result = { command: string; data: unknown; human: string };
export class EnterpriseCliFailure extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}
function invalid(message = '请核对企业命令参数。'): never {
  throw new EnterpriseCliFailure('ENTERPRISE_CLI_INPUT_INVALID', message);
}
const failSession = () => new EnterpriseCliFailure('ENTERPRISE_SESSION_FILE_INVALID', '需要本人专用的会话文件，请核对路径及权限。');
async function readPrivate(path: string, limit: number) {
  if (!isAbsolute(path)) throw failSession();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw failSession(); });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size === 0 || info.size > limit || (info.mode & 0o077)
      || (process.getuid && process.getuid() !== info.uid)) throw failSession();
    const bytes = Buffer.alloc(info.size + 1);
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== info.size) throw failSession();
    return JSON.parse(bytes.subarray(0, info.size).toString('utf8')) as unknown;
  } catch { throw failSession(); } finally { await file.close(); }
}
function origin(value: string) {
  try { return enterpriseEndpoint(value).origin; }
  catch { return invalid('请使用企业 HTTPS 服务地址，开发环境可使用本机回环地址。'); }
}
async function pair(base: string, tenantId: string, path: string): Promise<Result> {
  if (!isAbsolute(path) || !/^[^\u0000-\u001f\u007f]{1,200}$/u.test(tenantId)) invalid('请指定企业编号和新会话文件的绝对路径。');
  const token = randomBytes(32).toString('base64url');
  const file = await open(path, 'wx', 0o600).catch(() => { throw new EnterpriseCliFailure('SESSION_CREATE_FAILED', '无法创建会话文件，请选择新的私有文件路径。'); });
  try {
    await file.writeFile(JSON.stringify({ version: 1, origin: base, tenantId, token } satisfies SessionFile));
    await file.sync();
  } finally { await file.close(); }
  const challenge = createHash('sha256').update('mn-cli-v1:' + token).digest('hex');
  return { command: 'enterprise login', data: { origin: base, tenantId, challenge, status: 'pending' },
    human: '请在 ' + base + ' 的企业工作台登录并打开“命令行授权”，核对企业编号 ' + tenantId + ' 后输入本机配对码。\n' + challenge };
}
async function credentials(path: string) {
  const value = await readPrivate(path, 4096) as Partial<SessionFile> | null;
  if (!value || value.version !== 1 || typeof value.origin !== 'string' || origin(value.origin) !== value.origin
    || typeof value.tenantId !== 'string' || !value.tenantId || value.tenantId.length > 200
    || typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value.token)) throw failSession();
  return value as SessionFile;
}
function rejectResponse(status: number, mutation: boolean): never {
  if (status === 401) throw new EnterpriseCliFailure('SESSION_EXPIRED', '会话未授权或已失效，请在企业工作台重新配对。', 401);
  if (status === 403) throw new EnterpriseCliFailure('ACCESS_DENIED', '请核对成员权限和命令行授权范围。', 403);
  if (status === 409) throw new EnterpriseCliFailure('REQUEST_CONFLICT', '操作与当前版本或原请求冲突，请先核对当前记录。', 409);
  const unknown = mutation && (status >= 500 || status === 0);
  throw new EnterpriseCliFailure(unknown ? 'OUTCOME_UNKNOWN' : 'ENTERPRISE_REQUEST_REJECTED',
    unknown ? '提交结果未知。请先核对原操作，保留相同的请求内容和操作标识。' : '企业服务请求未完成，请核对连接和请求。', status);
}

export async function enterpriseCommand(args: Options, transport: typeof fetch): Promise<Result> {
  const [name] = args.positional;
  const options: Record<string, string[]> = {
    login: ['origin', 'tenant'], whoami: [], logout: [], workspaces: [], members: [], quota: ['workspace'],
    workflows: ['workspace'], inbox: ['workspace'], goals: ['workspace'], balance: ['workspace', 'order', 'date'],
    'workspace-create': ['name', 'mode', 'key'], 'member-set': ['member', 'action', 'version', 'key'],
    'goal-control': ['goal', 'action', 'version', 'key'], submit: ['workspace', 'input', 'key'],
  };
  if (!name || args.positional.length !== 1 || !Object.hasOwn(options, name)) invalid('请运行 mn --help 查看企业命令。');
  const fields = options[name]!;
  const required = (key: string) => {
    const value = args.flags.get(key);
    if (typeof value !== 'string' || !value.trim() || value !== value.trim()) invalid('请填写 --' + key);
    return value;
  };
  for (const key of args.flags.keys()) if (!['session', 'json', ...fields].includes(key)) invalid();
  const path = required('session');
  for (const key of fields) required(key);
  if (name === 'login') return pair(origin(required('origin')), required('tenant'), path);
  const { origin: base, token, tenantId } = await credentials(path);
  const authorization = 'Bearer mncli1.' + Buffer.from(JSON.stringify({ tenantId, token })).toString('base64url');
  async function send(url: string, request: RequestInit) {
    try {
      return await transport(new URL(url, base), { ...request, redirect: 'error', cache: 'no-store', credentials: 'omit',
        signal: AbortSignal.timeout(15000), headers: { Accept: 'application/json', authorization, ...request.headers } });
    } catch { return rejectResponse(0, request.method === 'POST'); }
  }
  async function call<K extends EnterpriseOperationId>(id: K, input: EnterpriseApiInputs[K]): Promise<EnterpriseApiOutputs[K]> {
    let req;
    try { req = enterpriseRequest(id, input); } catch { return invalid('参数与企业服务契约不匹配。'); }
    const write = req.method === 'POST';
    const response = await send(req.path, { method: req.method, headers: write ? { origin: base, 'Content-Type': 'application/json', ...req.headers } : {},
      ...(write ? { body: JSON.stringify(req.body) } : {}) });
    if (!response.ok) return rejectResponse(response.status, write);
    try { return parseEnterpriseResponse(id, await response.json()); }
    catch { return rejectResponse(0, write); }
  }
  const session = await call('enterpriseSession', {});
  if (session.tenantId !== tenantId || session.status !== 'active' || Date.parse(session.expiresAt) <= Date.now()
    || (session.profile === 'hosted' && !base.startsWith('https://'))) rejectResponse(401, false);
  const mutation = () => {
    const key = required('key');
    if (!/^[!-~]{1,200}$/u.test(key)) invalid('操作标识应为 1 至 200 个可见 ASCII 字符。');
    return { 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': key };
  };
  const version = () => {
    const raw = required('version');
    if (!/^[1-9][0-9]*$/u.test(raw) || !Number.isSafeInteger(Number(raw))) invalid('请提供当前记录的正整数版本。');
    return Number(raw);
  };
  const workspace = () => ({ workspaceId: required('workspace') });
  const result = (data: unknown, human?: string): Result => ({ command: 'enterprise ' + name, data, human: human ?? JSON.stringify(data, null, 2) });
  const member = (row: EnterpriseApiOutputs['commandOrganizationMember']) => ({
    id: row.id, displayName: row.displayName, status: row.status, organizationAdmin: row.organizationAdmin, streamVersion: row.streamVersion,
  });
  switch (name) {
    case 'whoami': {
      const { csrfToken: _csrf, ...safe } = session;
      return result(safe, session.displayName + ' · ' + session.tenantId + ' · 有效期至 ' + session.expiresAt);
    }
    case 'logout': {
      const response = await send('/v2/auth/logout', { method: 'POST', headers: { origin: base, 'X-CSRF-Token': session.csrfToken } });
      if (response.status !== 204) rejectResponse(response.status, true);
      return result({ revoked: true }, '本机命令行会话已撤销。');
    }
    case 'workspaces': return result(await call('listEnterpriseWorkspaces', {}));
    case 'members': return result((await call('listOrganizationMembers', { path: { organizationId: tenantId } })).map(member));
    case 'quota': return result(await call('getQuotaConfiguration', { path: workspace() }));
    case 'workflows': return result(await call('listEnterpriseWorkflows', { path: workspace() }));
    case 'inbox': return result(await call('listEnterpriseActions', { path: workspace() }));
    case 'goals': {
      const page = await call('listOperatingGoals', { path: workspace() });
      return result({ hasMore: page.hasMore, goals: page.goals.map(({ id, streamVersion, status, paused, cancelRequested, updatedAt }) =>
        ({ id, streamVersion, status, paused, cancelRequested, updatedAt })) });
    }
    case 'balance': return result((await call('getBusinessBalance', { path: { ...workspace(), orderId: required('order'), asOfDate: required('date') } })).values);
    case 'workspace-create': {
      const mode = required('mode');
      if (mode !== 'builtin' && mode !== 'sales') invalid();
      return result(await call('createEnterpriseWorkspace', { headers: mutation(), body: { name: required('name'), mode } }));
    }
    case 'member-set': {
      const type = required('action');
      if (type !== 'activate' && type !== 'disable') invalid();
      return result(member(await call('commandOrganizationMember', { path: { organizationId: tenantId, memberId: required('member') },
        headers: mutation(), body: { expectedStreamVersion: version(), type } })));
    }
    case 'goal-control': {
      const command = required('action');
      if (!['pause','resume','cancel'].includes(command)) invalid();
      const body = parseEnterpriseContract('EnterpriseGoalControl', { command, expectedStreamVersion: version() });
      return result(await call('controlOperatingGoal', { headers: mutation(), path: { goalId: required('goal') }, body }));
    }
    case 'submit': {
      const body = parseEnterpriseContract('EnterpriseOperatingRequest', await readPrivate(required('input'), 16384));
      return result(await call('submitOperatingRequest', { headers: mutation(), path: workspace(), body }));
    }
    default: return invalid();
  }
}
