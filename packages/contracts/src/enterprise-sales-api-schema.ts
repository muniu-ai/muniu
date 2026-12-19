// SPDX-License-Identifier: Apache-2.0
import { ENTERPRISE_SCHEMAS } from './enterprise-schema.js';
import type { JsonObject } from './json.js';

/** Provider protocol declarations; these are not mounted by the Muniu Host. */
export const ENTERPRISE_SALES_HTTP_OPERATIONS = [
  { id: 'readSalesProviderSnapshot', providerOperation: 'readSnapshot', method: 'post', path: '/v2/provider-connections/{connectionId}/snapshots/reads', body: 'EnterpriseProviderTransportRequest', response: 'EnterpriseProviderSnapshot' },
  { id: 'listSalesProviderChanges', providerOperation: 'listChanges', method: 'post', path: '/v2/provider-connections/{connectionId}/changes/queries', body: 'EnterpriseProviderTransportRequest', response: 'EnterpriseProviderChanges' },
  { id: 'readSalesProviderContent', providerOperation: 'readContent', method: 'post', path: '/v2/provider-connections/{connectionId}/content/reads', body: 'EnterpriseProviderTransportRequest', response: 'EnterpriseProviderContentView' },
  { id: 'readSalesQuotePackage', providerOperation: 'readPackage', method: 'post', path: '/v2/provider-connections/{connectionId}/packages/reads', body: 'EnterpriseProviderTransportRequest', response: 'EnterpriseProviderPackageContent' },
  { id: 'readSalesProjectExpenses', providerOperation: 'readProjectExpenses', method: 'post', path: '/v2/provider-connections/{connectionId}/project-expenses/reads', body: 'EnterpriseProviderTransportRequest', response: 'EnterpriseSalesProjectExpenseSnapshot' },
  { id: 'readSalesOrderBalance', providerOperation: 'readOrderBalance', method: 'post', path: '/v2/provider-connections/{connectionId}/order-balances/reads', body: 'EnterpriseProviderTransportRequest', response: 'EnterpriseSalesOrderBalance' },
] as const;

export const ENTERPRISE_SALES_PREPARATION_HTTP_OPERATION = {
  id: 'prepareSalesFollowupAction', providerOperation: 'prepareAction', method: 'post',
  path: '/v2/provider-connections/{connectionId}/actions/preparations', body: 'EnterpriseProviderTransportRequest',
  response: 'EnterpriseProviderPreparedAction', idempotencyKey: true,
} as const;

/** Provider execution endpoints use current leases and scoped receipt readers. */
export const ENTERPRISE_SALES_EXECUTION_HTTP_OPERATIONS = [
  { id: 'executeSalesFollowupAction', providerOperation: 'executeAction', method: 'post',
    path: '/v2/provider-connections/{connectionId}/actions/executions', body: 'EnterpriseSalesExecutionRequest', response: 'ActionReceipt', idempotencyKey: true },
  { id: 'getSalesFollowupReceipt', providerOperation: 'getReceipt', method: 'post',
    path: '/v2/provider-connections/{connectionId}/actions/receipts/queries', body: 'EnterpriseSalesFollowupReceiptRequest', response: 'ActionReceipt' },
] as const;

export function createEnterpriseSalesOpenApiDocument(): JsonObject {
  const paths: Record<string, JsonObject> = {};
  for (const operation of ENTERPRISE_SALES_HTTP_OPERATIONS) {
    paths[operation.path] = { post: { operationId: operation.id,
      'x-muniu-provider-operation': operation.providerOperation,
      security: [{ providerDelegation: [] }],
      parameters: [{ in: 'path', name: 'connectionId', required: true, schema: { type: 'string', minLength: 1, maxLength: 200 } }],
      requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/' + operation.body } } } },
      responses: { '200': { description: '授权读取结果', content: { 'application/json': { schema: { $ref: '#/components/schemas/' + operation.response } } } },
        ...Object.fromEntries([400, 401, 403, 404, 409, 413, 415, 503].map(status => [String(status), {
          description: '格式、当前授权、原版本或服务状态拒绝', content: { 'application/json': { schema: { $ref: '#/components/schemas/EnterpriseApiError' } } },
        }])) },
    } };
  }
  return { openapi: '3.1.0', info: { title: 'Muniu Sales Provider Read Protocol', version: '0.1.0', description: '协议定义；生产路由须由已配置的 Sales 服务实现并通过联调验收。' },
    paths, components: { schemas: ENTERPRISE_SCHEMAS as JsonObject,
      securitySchemes: { providerDelegation: { type: 'http', scheme: 'bearer', bearerFormat: 'muniu-provider-delegation+jwt' } } } };
}
