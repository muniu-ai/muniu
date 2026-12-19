// SPDX-License-Identifier: Apache-2.0
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { enterpriseRequest, parseEnterpriseResponse } from '@mn/contracts/enterprise-client';

export function enterpriseEndpoint(value: string): URL {
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/iu.test(value)) throw new Error('INVALID_ENTERPRISE_ORIGIN');
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (loopback && url.port === '7318' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) throw new Error('INVALID_ENTERPRISE_ORIGIN');
  return url;
}

// Inspect only the enterprise marker. Never open the database or initialize a missing directory.
async function verifyState(root: string): Promise<void> {
  if (!isAbsolute(root)) throw new Error('ABSOLUTE_PATH_REQUIRED');
  const folder = await lstat(root);
  if (!folder.isDirectory() || folder.isSymbolicLink() || (folder.mode & 0o077)) throw new Error('PRIVATE_DIRECTORY_REQUIRED');
  const file = await open(join(root, 'enterprise-state.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 4096 || (info.mode & 0o077)) throw new Error('INVALID_STATE_MARKER');
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) throw new Error('STATE_MARKER_CHANGED');
    const value = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
    if (value?.format !== 'muniu.enterprise.state' || value.version !== 1 || typeof value.instanceId !== 'string'
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(value.instanceId)) throw new Error('INCOMPATIBLE_STATE');
  } finally { await file.close(); }
}

export async function enterpriseDoctor(origin: string, stateRoot: string | undefined, request: typeof globalThis.fetch) {
  const base = enterpriseEndpoint(origin);
  if (stateRoot !== undefined) await verifyState(stateRoot);
  const route = enterpriseRequest('enterpriseHealth', {});
  const response = await request(new URL(route.path, base), { method: route.method, redirect: 'error', credentials: 'omit',
    cache: 'no-store', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json'))
    throw new Error('ENTERPRISE_HEALTH_UNAVAILABLE');
  const health = parseEnterpriseResponse('enterpriseHealth', await response.json());
  if (health.profile === 'hosted' && base.protocol !== 'https:') throw new Error('HTTPS_REQUIRED');
  return { status: health.status, profile: health.profile, state: stateRoot === undefined ? 'unchecked' : 'compatible' };
}
