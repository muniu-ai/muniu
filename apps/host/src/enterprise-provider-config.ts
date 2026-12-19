// SPDX-License-Identifier: Apache-2.0
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { EnterpriseError } from '@mn/enterprise-services';
import type { ProviderPeer, SalesProviderAction } from './enterprise-provider-request-registry.js';

interface ConfigurationOptions {
  readonly profile: 'development' | 'hosted';
  readonly environment?: Readonly<Record<string, string | undefined>>;
}
export interface EnterpriseProviderConfiguration {
  readonly profile: ConfigurationOptions['profile'];
  connectionFor(id: string, workspaceId: string): ProviderPeer | undefined;
  forWorkspace(tenantId: string, workspaceId: string): ProviderPeer | undefined;
}
function fail(): never { throw new EnterpriseError('ENTERPRISE_PROVIDER_CONFIG_INVALID', 503); }
function keyFailure(): never { throw new EnterpriseError('ENTERPRISE_PROVIDER_KEY_INVALID', 503); }
function object(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail();
  const result = value as Record<string, unknown>;
  if (required.some(key => !Object.hasOwn(result, key)) || Object.keys(result).some(key => !required.includes(key) && !optional.includes(key))) fail();
  return result;
}
function text(value: unknown, maximum = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) fail();
  return value;
}
function array(value: unknown, maximum: number): readonly unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > maximum) fail();
  return value;
}
const salesActions: ReadonlySet<SalesProviderAction> = new Set(['create_followup_task', 'update_followup_date', 'issue_quote_package']);
function actionList(value: unknown): readonly SalesProviderAction[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > salesActions.size || new Set(value).size !== value.length
    || value.some(action => !salesActions.has(action))) fail();
  return Object.freeze([...value]);
}
function publicKeys(value: unknown): ReadonlyMap<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  for (const raw of array(value, 16)) {
    const entry = object(raw, ['keyId', 'spki']), id = text(entry.keyId), encoded = text(entry.spki, 4096);
    if (keys.has(id)) fail();
    try {
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.toString('base64') !== encoded) fail();
      const key = createPublicKey({ key: bytes, type: 'spki', format: 'der' });
      if (key.asymmetricKeyType !== 'ed25519') fail();
      keys.set(id, key);
    } catch { fail(); }
  }
  return keys;
}
function privateKey(environment: Readonly<Record<string, string | undefined>>, name: string, expected: KeyObject): KeyObject {
  let bytes: Buffer | undefined;
  try {
    const encoded = environment[name];
    if (!encoded || encoded.length > 4096) keyFailure();
    bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) keyFailure();
    const key = createPrivateKey({ key: bytes, type: 'pkcs8', format: 'der' });
    if (key.asymmetricKeyType !== 'ed25519' || !createPublicKey(key).export({ type: 'spki', format: 'der' }).equals(expected.export({ type: 'spki', format: 'der' }))) keyFailure();
    return key;
  } catch { return keyFailure(); } finally { bytes?.fill(0); }
}
function endpoint(value: unknown, profile: ConfigurationOptions['profile']): string {
  const input = text(value, 2048);
  try {
    if (input !== input.trim() || /[\s?#]/u.test(input)) fail();
    const url = new URL(input);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || url.protocol !== 'https:' && !(profile === 'development' && url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) fail();
    return url.origin;
  } catch { return fail(); }
}

/** Reads only explicitly named federation variables; never discovers credentials or provisions identities. */
export function enterpriseProviderConfiguration(value: unknown, options: ConfigurationOptions): EnterpriseProviderConfiguration {
  if (!options || !['development', 'hosted'].includes(options.profile)) fail();
  if (value !== undefined && (!Array.isArray(value) || value.length > 100)) fail();
  const peers = new Map<string, ProviderPeer>(), workspaces = new Map<string, ProviderPeer>();
  const environment = options.environment ?? process.env;
  for (const raw of value as readonly unknown[] | undefined ?? []) {
    const input = object(raw, ['id', 'tenantId', 'workspaceId', 'version', 'enabled', 'endpoint', 'issuer', 'audience', 'keyId', 'verificationKeys', 'signingKeyEnvironment', 'serviceIdentity'], ['departmentMappings', 'allowedActions']);
    const id = text(input.id), tenantId = text(input.tenantId), workspaceId = text(input.workspaceId), keyId = text(input.keyId), keyEnvironment = text(input.signingKeyEnvironment);
    if (!Number.isSafeInteger(input.version) || Number(input.version) < 1 || typeof input.enabled !== 'boolean' || !/^MN_ENTERPRISE_PROVIDER_KEY_[A-Z0-9_]+$/u.test(keyEnvironment)) fail();
    const peerKey = JSON.stringify([id, workspaceId]), workspaceKey = JSON.stringify([tenantId, workspaceId]);
    if (peers.has(peerKey) || input.enabled && workspaces.has(workspaceKey)) fail();
    const address = endpoint(input.endpoint, options.profile), verificationKeys = publicKeys(input.verificationKeys);
    const signingPublicKey = verificationKeys.get(keyId); if (!signingPublicKey) fail();
    const remote = object(input.serviceIdentity, ['issuer', 'audience', 'subject', 'verificationKeys']);
    const serviceIdentity = { issuer: text(remote.issuer), audience: text(remote.audience), subject: text(remote.subject), verificationKeys: publicKeys(remote.verificationKeys) };
    const departmentMappings = new Map<string, string>();
    if (input.departmentMappings !== undefined) {
      if (!Array.isArray(input.departmentMappings) || input.departmentMappings.length > 1000) fail();
      for (const pair of input.departmentMappings) {
        if (!Array.isArray(pair) || pair.length !== 2) fail();
        const external = text(pair[0]), internal = text(pair[1]);
        if (departmentMappings.has(external)) fail();
        departmentMappings.set(external, internal);
      }
    }
    const issuer = text(input.issuer), audience = text(input.audience), allowedActions = actionList(input.allowedActions);
    const key = input.enabled ? privateKey(environment, keyEnvironment, signingPublicKey) : undefined;
    const peer: ProviderPeer = Object.freeze({ id, tenantId, workspaceId, version: Number(input.version), enabled: input.enabled, endpoint: address, issuer, audience, keyId,
      verificationKeys, serviceIdentity, allowedActions, ...(input.departmentMappings === undefined ? {} : { departmentMappings }),
      signingKey: async () => { if (!key) keyFailure(); return key; } });
    peers.set(peerKey, peer);
    if (peer.enabled) workspaces.set(workspaceKey, peer);
  }
  return Object.freeze({ profile: options.profile,
    connectionFor: (id: string, workspaceId: string) => peers.get(JSON.stringify([id, workspaceId])),
    forWorkspace: (tenantId: string, workspaceId: string) => workspaces.get(JSON.stringify([tenantId, workspaceId])),
  });
}
