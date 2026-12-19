// SPDX-License-Identifier: Apache-2.0
import { KeyObject, sign, verify } from 'node:crypto';
import { canonicalJson } from './integrity.js';
import { parseEnterpriseContract } from './enterprise-contracts.js';
import type { EnterpriseContractTypes } from './enterprise-types.js';

export class ProviderAssertionError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); this.name = 'ProviderAssertionError'; }
}

type Kind = 'delegation' | 'verification';
interface Claims {
  delegation: EnterpriseContractTypes['EnterpriseProviderDelegation'];
  verification: EnterpriseContractTypes['EnterpriseProviderVerification'];
}
interface Context { readonly issuer: string; readonly audience: string; readonly connectionId: string; readonly now: () => number; }
const claimSchema = { delegation: 'EnterpriseProviderDelegation', verification: 'EnterpriseProviderVerification' } as const;
const headerSchema = { delegation: 'EnterpriseProviderDelegationHeader', verification: 'EnterpriseProviderVerificationHeader' } as const;
const tokenType = { delegation: 'muniu-provider-delegation+jwt', verification: 'muniu-provider-verification+jwt' } as const;
function fail(code: string, status = 401): never { throw new ProviderAssertionError(code, status); }

function parseClaims<K extends Kind>(kind: K, input: unknown): Claims[K] {
  try { return parseEnterpriseContract(claimSchema[kind], input) as Claims[K]; }
  catch { return fail('FEDERATION_TOKEN_INVALID'); }
}
function current(claims: Claims[Kind], context: Context, signing: boolean): void {
  const now = context.now();
  if (!Number.isSafeInteger(now) || now <= 0) fail('FEDERATION_CLOCK_INVALID', 503);
  if (claims.iss !== context.issuer || claims.aud !== context.audience || claims.connectionId !== context.connectionId) fail('FEDERATION_CONTEXT_MISMATCH');
  if (claims.exp <= claims.iat || claims.exp - claims.iat > 30 || claims.iat > now + 5) fail('FEDERATION_TOKEN_TIME_INVALID');
  if (claims.exp <= now) fail(signing ? 'FEDERATION_TOKEN_TIME_INVALID' : 'FEDERATION_TOKEN_EXPIRED');
}
function key(value: KeyObject, type: 'private' | 'public'): void {
  if (!(value instanceof KeyObject) || value.type !== type || value.asymmetricKeyType !== 'ed25519') fail('FEDERATION_KEY_INVALID', 503);
}
function bytes(part: string, maximum: number): Buffer {
  if (!part || part.length > maximum || !/^[A-Za-z0-9_-]+$/u.test(part)) fail('FEDERATION_TOKEN_INVALID');
  const value = Buffer.from(part, 'base64url');
  if (value.toString('base64url') !== part) fail('FEDERATION_TOKEN_INVALID');
  return value;
}
function json(part: string, maximum: number): unknown {
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes(part, maximum)), value: unknown = JSON.parse(raw);
    if (canonicalJson(value) !== raw) fail('FEDERATION_TOKEN_INVALID');
    return value;
  } catch { return fail('FEDERATION_TOKEN_INVALID'); }
}

/** Cryptographic framing only. The receiving service must still validate the stored grant and current authority. */
export function signProviderAssertion<K extends Kind>(kind: K, input: Claims[K], options: Context & { readonly keyId: string; readonly privateKey: KeyObject }): string {
  if (!Object.hasOwn(claimSchema, kind)) fail('FEDERATION_TOKEN_INVALID');
  const claims = parseClaims(kind, input); current(claims, options, true); key(options.privateKey, 'private');
  let header: unknown;
  try { header = parseEnterpriseContract(headerSchema[kind], { alg: 'EdDSA', typ: tokenType[kind], kid: options.keyId }); }
  catch { return fail('FEDERATION_TOKEN_INVALID'); }
  const content = Buffer.from(canonicalJson(header)).toString('base64url') + '.' + Buffer.from(canonicalJson(claims)).toString('base64url');
  const token = content + '.' + sign(null, Buffer.from(content), options.privateKey).toString('base64url');
  if (token.length > 16384) fail('FEDERATION_TOKEN_INVALID');
  return token;
}

export function verifyProviderAssertion<K extends Kind>(kind: K, token: string, options: Context & { readonly keys: ReadonlyMap<string, KeyObject> }): Claims[K] {
  if (!Object.hasOwn(claimSchema, kind) || typeof token !== 'string' || token.length > 16384) fail('FEDERATION_TOKEN_INVALID');
  const parts = token.split('.'); if (parts.length !== 3) fail('FEDERATION_TOKEN_INVALID');
  let header: EnterpriseContractTypes['EnterpriseProviderDelegationHeader'] | EnterpriseContractTypes['EnterpriseProviderVerificationHeader'];
  try { header = parseEnterpriseContract(headerSchema[kind], json(parts[0]!, 1024)); }
  catch { return fail('FEDERATION_TOKEN_INVALID'); }
  const verificationKey = options.keys.get(header.kid); if (!verificationKey) fail('FEDERATION_KEY_UNKNOWN');
  key(verificationKey, 'public');
  const signature = bytes(parts[2]!, 128); if (signature.byteLength !== 64) fail('FEDERATION_TOKEN_INVALID');
  if (!verify(null, Buffer.from(parts[0] + '.' + parts[1]), verificationKey, signature)) fail('FEDERATION_SIGNATURE_INVALID');
  const claims = parseClaims(kind, json(parts[1]!, 15000)); current(claims, options, false);
  return claims;
}
