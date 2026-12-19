// SPDX-License-Identifier: Apache-2.0
import type { JsonObject } from './json.js';
import { ENTERPRISE_OBJECT_TYPES } from './enterprise-object-types.js';
import { externalObjectReferenceSchema } from './enterprise-object-reference-schema.js';

const text = { type: 'string', minLength: 1, maxLength: 200, pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$' };
const nonnegative = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const positive = { ...nonnegative, minimum: 1 };
const digest = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const object = (properties: Record<string, JsonObject>, optional: string[] = []): JsonObject => ({ type: 'object', properties, required: Object.keys(properties).filter(key => !optional.includes(key)), additionalProperties: false });
const header = (typ: string) => object({ alg: { const: 'EdDSA' }, typ: { const: typ }, kid: text });
const claims = { version: { const: 1 }, iss: text, aud: text, sub: text, iat: positive, exp: positive, jti: text };
const nullable = (schema: JsonObject) => ({ oneOf: [schema, { type: 'null' }] });
const fieldClasses = { type: 'array', maxItems: 4, uniqueItems: true, items: { type: 'string', enum: ['public', 'price', 'cost', 'contact'] } };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const delegationToken = { type: 'string', minLength: 1, maxLength: 16384, pattern: '^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$' };
const ownership = { ownerIdentity: nullable(object({ issuer: text, subject: text })), departmentId: nullable(text), orderId: nullable(text) };
const salesCustomer = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'customer' } });
const salesContact = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'contact' } });
const salesOpportunity = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'opportunity' } });
const salesOrder = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'order' } });
const salesQuote = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'quote_version' } });
const salesContract = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'contract' } });
const salesPaymentSchedule = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'payment_schedule' } });
const salesReceipt = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'receipt' } });
const salesRefund = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'refund' } });
const salesAdjustment = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'adjustment' } });
const salesExpense = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { const: 'expense' } });
const expenseProject = { allOf: [ref('BusinessObjectRef'), { type: 'object', properties: { objectType: { const: 'project' } },
  required: ['objectType'], additionalProperties: true }] };
const changeRequest = { allOf: [ref('BusinessObjectRef'), { type: 'object', properties: { objectType: { const: 'change_request' } },
  required: ['objectType'], additionalProperties: true }] };
const cancellationLines = { type: 'array', maxItems: 100, items: object({ lineId: text, quantity: positive }) };
const otherSalesObject = externalObjectReferenceSchema({ provider: { const: 'sales' }, objectType: { type: 'string', enum: ENTERPRISE_OBJECT_TYPES.filter(type => !['contact', 'opportunity', 'order', 'quote_version', 'contract', 'payment_schedule', 'receipt', 'refund', 'adjustment', 'expense'].includes(type)) } });
const customerRelations = (currentRootReference: JsonObject) => object({
  currentRootReference,
  currentCustomer: ref('EnterpriseProviderCustomerResourceDescriptor'),
  historicalCustomer: ref('EnterpriseProviderCustomerResourceDescriptor'),
});
const orderRelations = (currentRootReference: JsonObject) => object({ currentRootReference,
  currentOrder: ref('EnterpriseProviderFinancialOrderDescriptor'), historicalOrder: ref('EnterpriseProviderFinancialOrderDescriptor') });
// The lookahead excludes exactly "sales", rather than treating a final newline as end-of-input.
const otherProvider = externalObjectReferenceSchema({ provider: { type: 'string', minLength: 1, pattern: '^(?!sales(?![\\s\\S]))' } });
export const ENTERPRISE_PROVIDER_OPERATION_SCHEMAS = { readSnapshot: 'EnterpriseProviderSnapshotRequest', listChanges: 'EnterpriseProviderChangesQuery', prepareAction: 'EnterpriseProviderActionPreparation',
  executeAction: 'ActionIntent', getReceipt: 'EnterpriseProviderReceiptQuery', readContent: 'EnterpriseProviderContentQuery', readPackage: 'EnterpriseProviderContentQuery',
  readReceiptEvidence: 'EnterpriseProviderContentQuery', checkExpenseProject: 'EnterpriseExpenseProjectCheck',
  readProjectExpenses: 'EnterpriseSalesProjectExpenseQuery', readOrderBalance: 'EnterpriseSalesOrderBalanceQuery',
  checkOrderCancellation: 'EnterpriseSalesOrderCancellationCheck', checkOrderAddition: 'EnterpriseSalesOrderAdditionCheck' } as const;

export const ENTERPRISE_FEDERATION_SCHEMAS: Readonly<Record<string, JsonObject>> = {
  EnterpriseProviderCurrentOrderQuery: object({ reference: salesOrder, consistency: { const: 'current' } }),
  EnterpriseProviderCurrentFinancialQuery: object({ reference: { oneOf: [salesPaymentSchedule, salesAdjustment] }, consistency: { const: 'current' } }),
  EnterpriseProviderSnapshotRequest: { oneOf: [ref('EnterpriseProviderObjectReference'), ref('EnterpriseProviderCurrentOrderQuery'), ref('EnterpriseProviderCurrentFinancialQuery')] },
  EnterpriseSalesPaymentReference: salesPaymentSchedule,
  EnterpriseSalesAdjustmentReference: salesAdjustment,
  EnterpriseSalesPaymentChangeFacts: object({ order: salesOrder, payment: salesPaymentSchedule, amountCents: positive, dueDate: { type: 'string', format: 'date' },
    adjustment: salesAdjustment, priorPaymentVersion: text }, ['adjustment', 'priorPaymentVersion']),
  EnterpriseExpenseProjectCheck: object({ projectReference: expenseProject, orderReference: salesOrder, purpose: { type: 'string', enum: ['prepare', 'confirm'] } }),
  EnterpriseSalesProjectExpenseQuery: object({ projectReference: expenseProject, orderReference: salesOrder }),
  EnterpriseSalesProjectExpenseSnapshot: object({ projectReference: expenseProject, orderReference: salesOrder,
    expenses: { type: 'array', maxItems: 100, items: object({ reference: salesExpense, amountCents: positive, businessDate: { type: 'string', format: 'date' } }) },
    draftCount: { ...nonnegative, maximum: 100 }, totalCents: nonnegative, orderTotalCents: nonnegative }),
  EnterpriseSalesProjectExpensePreview: object({ snapshot: ref('EnterpriseSalesProjectExpenseSnapshot'), digest }),
  EnterpriseSalesOrderBalanceQuery: object({ reference: salesOrder, asOfDate: { type: 'string', format: 'date' } }),
  EnterpriseSalesOrderBalance: object({ reference: salesOrder, asOfDate: { type: 'string', format: 'date' }, values: ref('EnterpriseOrderBalanceValues') }),
  EnterpriseSalesOrderCancellationCheck: object({ changeReference: changeRequest }),
  EnterpriseSalesOrderCancellationScope: object({ changeReference: changeRequest, projectReference: expenseProject, orderReference: salesOrder,
    cancelledLines: { ...cancellationLines, minItems: 1 }, deliveredLines: cancellationLines }),
  EnterpriseSalesOrderCancellation: object({ changeReference: changeRequest, previousVersion: text, cancelledLines: { ...cancellationLines, minItems: 1 } }),
  EnterpriseSalesOrderAdditionCheck: object({ changeReference: changeRequest, originalOrderReference: salesOrder,
    purpose: { type: 'string', enum: ['prepare', 'activate'] } }),
  EnterpriseSalesOrderAdditionScope: object({ changeReference: changeRequest, originalOrderReference: salesOrder,
    changeKind: { type: 'string', enum: ['scope', 'amount', 'scope_and_amount'] } }),
  EnterpriseSalesOrderAddition: object({ changeReference: changeRequest, originalOrder: salesOrder, originalContract: salesContract,
    mode: { type: 'string', enum: ['supplemental_contract', 'same_contract', 'independent_order'] } }),
  EnterpriseExpenseProjectGrant: object({ projectGrant: { type: 'string', minLength: 1, maxLength: 16384, pattern: '^[A-Za-z0-9_-]+$' },
    expiresAt: { type: 'string', format: 'date-time' } }),
  EnterpriseProviderTransportRequest: { oneOf: Object.entries(ENTERPRISE_PROVIDER_OPERATION_SCHEMAS).map(([operation, schema]) => object({ workspaceId: text, connectionId: text, operation: { const: operation }, body: ref(schema), idempotencyKey: text }, ['prepareAction', 'executeAction'].includes(operation) ? [] : ['idempotencyKey'])) },
  EnterpriseSalesFollowupExecutionRequest: object({ workspaceId: text, connectionId: text, operation: { const: 'executeAction' }, idempotencyKey: text,
    body: { allOf: [ref('ActionIntent'), { type: 'object', properties: { provider: { const: 'sales' }, status: { const: 'committed' },
      target: { oneOf: [salesCustomer, salesOpportunity] }, action: { type: 'string', enum: ['create_followup_task', 'update_followup_date'] }, executionApprovalRef: text },
    required: ['provider', 'status', 'target', 'action', 'executionApprovalRef'], additionalProperties: true }] } }),
  EnterpriseSalesQuoteExecutionRequest: object({ workspaceId: text, connectionId: text, operation: { const: 'executeAction' }, idempotencyKey: text,
    body: { allOf: [ref('ActionIntent'), { type: 'object', properties: { provider: { const: 'sales' }, status: { const: 'committed' },
      target: salesQuote, action: { const: 'issue_quote_package' }, executionApprovalRef: text, businessApprovalRef: text },
    required: ['provider', 'status', 'target', 'action', 'executionApprovalRef', 'businessApprovalRef'], additionalProperties: true }] } }),
  EnterpriseSalesExecutionRequest: { oneOf: [ref('EnterpriseSalesFollowupExecutionRequest'), ref('EnterpriseSalesQuoteExecutionRequest')] },
  EnterpriseSalesExecutionApproval: object({ approvalId: text, actionDigest: digest, identity: object({ issuer: text, subject: text, sessionEpoch: positive }) }),
  EnterpriseSalesFollowupReceiptRequest: object({ workspaceId: text, connectionId: text, operation: { const: 'getReceipt' }, body: ref('EnterpriseProviderReceiptQuery') }),
  EnterpriseProviderRequestCheck: object({ delegation: delegationToken, request: ref('EnterpriseProviderTransportRequest') }),
  EnterpriseProviderReadObjectScope: object({
    objectType: { type: 'string', enum: ['customer', 'opportunity', 'order'] },
    objectId: text,
    fields: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: text },
  }),
  EnterpriseProviderRequestStatus: object({
    authorizationRevision: digest,
    expiresAt: { type: 'string', format: 'date-time' },
    changeObjectTypes: { type: 'array', uniqueItems: true, maxItems: ENTERPRISE_OBJECT_TYPES.length, items: { type: 'string', enum: [...ENTERPRISE_OBJECT_TYPES] } },
    readScope: { type: 'array', minItems: 1, maxItems: 100, items: ref('EnterpriseProviderReadObjectScope') },
    executionApproval: ref('EnterpriseSalesExecutionApproval'), receiptObjectType: { type: 'string', enum: ['customer', 'opportunity', 'quote_version'] },
    packageOfficial: { type: 'boolean' }, expenseProject: ref('EnterpriseExpenseProjectCheck'), projectExpenses: ref('EnterpriseSalesProjectExpenseQuery'),
    orderBalance: ref('EnterpriseSalesOrderBalanceQuery'), orderCancellation: ref('EnterpriseSalesOrderCancellationScope'), orderAddition: ref('EnterpriseSalesOrderAdditionScope'),
  }, ['readScope', 'executionApproval', 'receiptObjectType', 'packageOfficial', 'expenseProject', 'projectExpenses', 'orderBalance', 'orderCancellation', 'orderAddition']),
  EnterpriseProviderResourceCheckRequest: object({ delegation: delegationToken, request: ref('EnterpriseProviderTransportRequest'), resource: ref('EnterpriseProviderResourceDescriptor') }),
  EnterpriseProviderCustomerResourceDescriptor: object({ reference: salesCustomer, ...ownership }),
  EnterpriseProviderContactCustomerRelations: customerRelations(salesContact),
  EnterpriseProviderOpportunityCustomerRelations: customerRelations(salesOpportunity),
  EnterpriseProviderOrderCustomerRelations: customerRelations(salesOrder),
  EnterpriseProviderQuoteCustomerRelations: customerRelations(salesQuote),
  EnterpriseProviderContractCustomerRelations: customerRelations(salesContract),
  EnterpriseProviderFinancialOrderDescriptor: object({ reference: salesOrder, ...ownership, orderId: text }),
  EnterpriseProviderPaymentScheduleOrderRelations: orderRelations(salesPaymentSchedule),
  EnterpriseProviderReceiptOrderRelations: orderRelations(salesReceipt),
  EnterpriseProviderRefundOrderRelations: orderRelations(salesRefund),
  EnterpriseProviderAdjustmentOrderRelations: orderRelations(salesAdjustment),
  EnterpriseProviderExpenseOrderRelations: orderRelations(salesExpense),
  EnterpriseProviderQuoteResourceDescriptor: object({ reference: salesQuote, ...ownership, quoteMakerIdentity: ownership.ownerIdentity,
    customerRelations: ref('EnterpriseProviderQuoteCustomerRelations') }),
  EnterpriseProviderResourceDescriptor: { oneOf: [
    object({ reference: otherProvider, ...ownership }),
    object({ reference: otherSalesObject, ...ownership }),
    object({ reference: salesContact, ...ownership, customerRelations: ref('EnterpriseProviderContactCustomerRelations') }),
    object({ reference: salesOpportunity, ...ownership, customerRelations: ref('EnterpriseProviderOpportunityCustomerRelations') }),
    object({ reference: salesOrder, ...ownership, customerRelations: ref('EnterpriseProviderOrderCustomerRelations') }),
    object({ reference: salesContract, ...ownership, customerRelations: ref('EnterpriseProviderContractCustomerRelations') }),
    object({ reference: salesPaymentSchedule, ...ownership, orderId: text, orderRelations: ref('EnterpriseProviderPaymentScheduleOrderRelations') }),
    object({ reference: salesReceipt, ...ownership, orderId: text, orderRelations: ref('EnterpriseProviderReceiptOrderRelations') }),
    object({ reference: salesRefund, ...ownership, orderId: text, orderRelations: ref('EnterpriseProviderRefundOrderRelations') }),
    object({ reference: salesAdjustment, ...ownership, orderId: text, orderRelations: ref('EnterpriseProviderAdjustmentOrderRelations') }),
    object({ reference: salesExpense, ...ownership, orderId: text, orderRelations: ref('EnterpriseProviderExpenseOrderRelations'), projectReference: expenseProject }),
    ref('EnterpriseProviderQuoteResourceDescriptor'),
  ] },
  EnterpriseProviderResourceAccess: object({ readableFieldClasses: fieldClasses, writableFieldClasses: fieldClasses }),
  EnterpriseProviderReceiptQuery: object({ operationKey: text }),
  EnterpriseProviderDelegationHeader: header('muniu-provider-delegation+jwt'),
  EnterpriseProviderVerificationHeader: header('muniu-provider-verification+jwt'),
  EnterpriseProviderDelegation: object({
    ...claims,
    tenantId: text, workspaceId: text, connectionId: text, bindingVersion: positive,
    identity: object({ issuer: text, subject: text, sessionEpoch: positive }),
    grantId: text,
    authorizationRevision: digest,
    operation: { type: 'string', enum: Object.keys(ENTERPRISE_PROVIDER_OPERATION_SCHEMAS) },
    requestDigest: digest,
  }),
  EnterpriseProviderVerification: object({ ...claims, connectionId: text, delegationId: text, requestDigest: digest }),
};
