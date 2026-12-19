// SPDX-License-Identifier: Apache-2.0
import type { JsonObject } from './json.js';
const text = { type: 'string', minLength: 1, maxLength: 200, pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$' };
const timestamp = { type: 'string', format: 'date-time' }, version = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const object = (properties: Record<string, JsonObject>, optional: string[] = []): JsonObject => ({ type: 'object', properties, required: Object.keys(properties).filter(k => !optional.includes(k)), additionalProperties: false });
const reference = { oneOf: [ref('BusinessObjectRef'), ref('ExternalObjectRef')] };
const base = { tenantId: text, workspaceId: text, operationKey: text, providerBindingVersion: version, target: reference, expiresAt: timestamp };
const actions = (shared: Record<string, JsonObject>, optional: string[] = []): JsonObject => ({ oneOf: [
  object({ ...shared, action: { const: 'create_followup_task' }, input: object({ title: text, dueAt: timestamp, description: { type: 'string', maxLength: 2000 } }, ['description']) }, optional),
  object({ ...shared, action: { const: 'update_followup_date' }, input: object({ nextFollowupAt: timestamp }) }, optional),
  object({ ...shared, action: { const: 'issue_quote_package' }, businessApprovalRef: text, input: object({ format: { type: 'string', enum: ['docx', 'pdf', 'xlsx'] } }) }, optional),
] });
export const ENTERPRISE_PROVIDER_SCHEMAS: Readonly<Record<string, JsonObject>> = {
  EnterpriseProviderObjectReference: reference,
  EnterpriseProviderChangesQuery: object({ cursor: { oneOf: [{ type: 'string', minLength: 1, maxLength: 4096 }, { type: 'null' }] } }),
  EnterpriseProviderContentQuery: object({ reference: text }),
  EnterpriseProviderContentView: object({ reference: ref('EnterpriseProviderObjectReference'), values: { type: 'object', additionalProperties: true } }),
  EnterpriseSalesOrderDeliveryScope: object({
    status: { const: 'active' },
    customerId: { type: 'string', format: 'uuid' },
    activatedAt: timestamp,
    scopeLines: { type: 'array', maxItems: 100, items: object({
      lineId: { type: 'string', pattern: '^line-[1-9][0-9]*$', maxLength: 100 },
      name: { type: 'string', minLength: 1, maxLength: 200 },
      unit: { type: 'string', minLength: 1, maxLength: 200 },
      quantity: version,
      scope: { type: 'string', minLength: 1, maxLength: 4000 },
      acceptanceCriteria: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 2000 } },
    }) },
    cancellation: ref('EnterpriseSalesOrderCancellation'),
    addition: ref('EnterpriseSalesOrderAddition'),
  }, ['cancellation', 'addition']),
  EnterpriseProviderInitialization: object({ expectedStreamVersion: { ...version, minimum: 0 } }),
  EnterpriseProviderActionCreate: actions({ target: reference, responsibilityId: text, expiresAt: timestamp, policyId: text }, ['policyId']),
  EnterpriseProviderActionPreparation: actions(base),
  EnterpriseProviderQuoteFile: object({ protectedContentRef: text, digest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    mediaType: { type: 'string', enum: ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'] },
    byteLength: { type: 'integer', minimum: 1, maximum: 8 * 1024 * 1024 }, rendererVersion: text,
    rendererInputDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' }, fontSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  }, ['byteLength', 'rendererVersion', 'rendererInputDigest', 'fontSha256']),
  EnterpriseProviderReceiptEvidence: object({ receipt: ref('ActionReceipt'), target: reference, result: reference }, ['result']),
  EnterpriseProviderActionPreview: object({ request: ref('EnterpriseProviderActionPreparation'), inputDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' }, document: ref('EnterpriseProviderQuoteFile') }, ['document']),
  EnterpriseProviderPackageContent: object({ reference: text, source: reference, mediaType: text, digest: { type: 'string', pattern: '^[a-f0-9]{64}$' }, bytesBase64: { type: 'string', minLength: 1 }, official: { type: 'boolean' } }),
  EnterpriseProviderPreparedAction: object({ preparedInputRef: text, inputDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' }, target: reference,
    expiresAt: timestamp, document: ref('EnterpriseProviderQuoteFile') }, ['document']),
  EnterpriseProviderSnapshot: object({ objectRef: reference, protectedContentRef: text, observedAt: timestamp }),
  EnterpriseProviderChanges: object({ changes: { type: 'array', maxItems: 500, items: object({ sourceEventId: text, sourceEventType: text, sourceOccurredAt: timestamp, snapshot: ref('EnterpriseProviderSnapshot'), origin: { type: 'string', enum: ['external', 'muniu'] }, causedByOperationKey: text, causedByGoalId: text }, ['origin', 'causedByOperationKey', 'causedByGoalId']) }, nextCursor: { type: 'string', minLength: 1, maxLength: 4096 } }),
};
