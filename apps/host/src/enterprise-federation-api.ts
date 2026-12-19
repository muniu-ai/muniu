// SPDX-License-Identifier: Apache-2.0
import { ENTERPRISE_SERVICE_HTTP_OPERATIONS, parseEnterpriseContract } from '@mn/contracts';
import { EnterpriseError } from '@mn/enterprise-services';
import type { EnterpriseProviderRequestRegistry } from './enterprise-provider-request-registry.js';

export async function dispatchEnterpriseFederation(input: { request: Request; readBody: (request: Request) => Promise<unknown>; federation?: EnterpriseProviderRequestRegistry }) {
  const url = new URL(input.request.url);
  const matched = ENTERPRISE_SERVICE_HTTP_OPERATIONS.map(operation => ({ operation,
    match: new RegExp('^' + operation.path.replace('{connectionId}', '([^/]+)') + '$', 'u').exec(url.pathname) }))
    .find(value => value.match && input.request.method.toLowerCase() === value.operation.method);
  if (!matched) return { handled: false as const };
  const { operation, match } = matched;
  if (!input.federation) throw new EnterpriseError('FEDERATION_SERVICE_UNCONFIGURED', 503);
  if (url.search) throw new EnterpriseError('INVALID_QUERY', 400);
  if (['cookie', 'origin', 'x-csrf-token'].some(name => input.request.headers.has(name))) throw new EnterpriseError('FEDERATION_BROWSER_CREDENTIALS_REJECTED', 403);
  const authorization = /^Bearer ([A-Za-z0-9_.-]{1,16384})$/u.exec(input.request.headers.get('authorization') ?? '');
  if (!authorization) throw new EnterpriseError('FEDERATION_SERVICE_AUTHENTICATION_REQUIRED', 401);
  let connectionId: string;
  try { connectionId = decodeURIComponent(match![1]!); } catch { throw new EnterpriseError('INVALID_PATH', 400); }
  const raw = await input.readBody(input.request);
  let body;
  try { body = parseEnterpriseContract(operation.body, raw); } catch { throw new EnterpriseError('INVALID_BODY', 400); }
  if (connectionId !== body.request.connectionId) throw new EnterpriseError('FEDERATION_REQUEST_MISMATCH', 409);
  const value = 'resource' in body
    ? await input.federation.checkResourceFromPeer(authorization[1]!, body.delegation, body.request, body.resource)
    : await input.federation.inspectFromPeer(authorization[1]!, body.delegation, body.request).then(result => ({
      authorizationRevision: result.claims.authorizationRevision, expiresAt: new Date(result.claims.exp * 1000).toISOString(),
      changeObjectTypes: result.changeObjectTypes,
      ...(result.executionApproval ? { executionApproval: result.executionApproval } : {}),
      ...(result.receiptObjectType ? { receiptObjectType: result.receiptObjectType } : {}),
      ...(result.quotePackage ? { packageOfficial: result.quotePackage.official } : {}),
      ...(result.expenseProject ? { expenseProject: result.expenseProject } : {}),
      ...(result.projectExpenses ? { projectExpenses: result.projectExpenses } : {}),
      ...(result.orderBalance ? { orderBalance: result.orderBalance } : {}),
      ...(result.orderCancellation ? { orderCancellation: result.orderCancellation } : {}),
      ...(result.orderAddition ? { orderAddition: result.orderAddition } : {}),
      ...(result.readScope ? { readScope: result.readScope } : {}),
    }));
  return { handled: true as const, value, response: operation.response };
}
