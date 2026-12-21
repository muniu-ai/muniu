// SPDX-License-Identifier: Apache-2.0
import { ENTERPRISE_SCHEMAS } from './enterprise-schema.js';
export { ENTERPRISE_SALES_HTTP_OPERATIONS, ENTERPRISE_SALES_PREPARATION_HTTP_OPERATION, ENTERPRISE_SALES_EXECUTION_HTTP_OPERATIONS, createEnterpriseSalesOpenApiDocument } from './enterprise-sales-api-schema.js';
import type { JsonObject } from './json.js';
export const ENTERPRISE_SERVICE_HTTP_OPERATIONS = [
  { id: 'checkFederatedProviderResource', method: 'post', path: '/v2/provider-connections/{connectionId}/resource-checks', body: 'EnterpriseProviderResourceCheckRequest', response: 'EnterpriseProviderResourceAccess', mutation: false, authentication: 'provider_service' },
  { id: 'checkFederatedProviderRequest', method: 'post', path: '/v2/provider-connections/{connectionId}/request-checks', body: 'EnterpriseProviderRequestCheck', response: 'EnterpriseProviderRequestStatus', mutation: false, authentication: 'provider_service' },
] as const;
export const ENTERPRISE_HTTP_OPERATIONS = [
  { id: 'listEnterpriseLoginOrganizations', method: 'get', path: '/v2/auth/organizations', response: 'EnterpriseLoginDirectory', mutation: false },
  { id: 'getEnterpriseBusinessCapabilities', method: 'get', path: '/v2/workspaces/{workspaceId}/business-capabilities/{objectType}/{objectId}', response: 'EnterpriseBusinessCapabilities', mutation: false },
  { id: 'checkEnterpriseBusinessCommand', method: 'post', path: '/v2/workspaces/{workspaceId}/business-command-checks', body: 'EnterpriseBusinessCommand', response: 'EnterpriseBusinessCommandCheck', mutation: false },
  { id: 'queryEnterpriseCustomerCreationDepartments', method: 'post', path: '/v2/workspaces/{workspaceId}/customer-creation-departments/queries', body: 'EnterpriseCustomerCreationQuery', response: 'EnterpriseCustomerCreationDepartments', mutation: false },
  { id: 'listWecomNotices', method: 'get', path: '/v2/workspaces/{workspaceId}/wecom-notices', response: 'WecomNoticeList', mutation: false },
  { id: 'getWecomNotice', method: 'get', path: '/v2/workspaces/{workspaceId}/wecom-notices/{noticeId}', response: 'WecomNoticeView', mutation: false },
  { id: 'prepareWecomNotice', method: 'post', path: '/v2/workspaces/{workspaceId}/wecom-notices/{noticeId}/preparations', body: 'WecomNoticePreparation', response: 'WecomNoticeResult', mutation: true },
  { id: 'decideWecomNotice', method: 'post', path: '/v2/workspaces/{workspaceId}/wecom-notices/{noticeId}/decisions', body: 'WecomNoticeDecision', response: 'WecomNoticeResult', mutation: true },
  { id: 'reconcileWecomNotice', method: 'post', path: '/v2/workspaces/{workspaceId}/wecom-notices/{noticeId}/reconciliations', body: 'WecomNoticeReconciliation', response: 'WecomNoticeResult', mutation: true },
  { id: 'configureWecomConnection', method: 'post', path: '/v2/workspaces/{workspaceId}/connections/wecom', body: 'WecomConnectionWrite', response: 'WecomConnectionView', mutation: true },
  { id: 'getWecomConnectionState', method: 'get', path: '/v2/workspaces/{workspaceId}/connections/wecom/{connectionId}/state', response: 'WecomConnectionState', mutation: false },
  { id: 'getWecomConnection', method: 'get', path: '/v2/workspaces/{workspaceId}/connections/wecom/{connectionId}', response: 'WecomConnectionView', mutation: false },
  { id: 'bindWecomMember', method: 'post', path: '/v2/workspaces/{workspaceId}/connections/wecom/{connectionId}/members', body: 'WecomMemberMappingWrite', response: 'WecomMemberMappingView', mutation: true },
  { id: 'revokeWecomMember', method: 'post', path: '/v2/workspaces/{workspaceId}/connections/wecom/{connectionId}/members/{userId}/revocations', body: 'WecomMemberMappingRevoke', response: 'WecomMemberMappingView', mutation: true },
  { id: 'readEnterpriseProviderReceiptEvidence', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/receipts/reads', body: 'EnterpriseProviderContentQuery', response: 'EnterpriseProviderReceiptEvidence', mutation: false },
  { id: 'initializeEnterpriseProvider', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/initializations', body: 'EnterpriseProviderInitialization', response: 'ProviderBinding', mutation: true },
  { id: 'readEnterpriseProviderSnapshot', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/snapshots', body: 'EnterpriseProviderObjectReference', response: 'EnterpriseProviderSnapshot', mutation: false },
  { id: 'listEnterpriseProviderChanges', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/changes', body: 'EnterpriseProviderChangesQuery', response: 'EnterpriseProviderChanges', mutation: false },
  { id: 'readEnterpriseProviderContent', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/content/reads', body: 'EnterpriseProviderContentQuery', response: 'EnterpriseProviderContentView', mutation: false },
  { id: 'createEnterpriseProviderAction', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/actions', body: 'EnterpriseProviderActionCreate', response: 'EnterpriseActionView', mutation: true },
  { id: 'previewEnterpriseProviderAction', method: 'get', path: '/v2/actions/{actionId}/preview', response: 'EnterpriseProviderActionPreview', mutation: false },
  { id: 'readEnterpriseProviderPackage', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/packages/reads', body: 'EnterpriseProviderContentQuery', response: 'EnterpriseProviderPackageContent', mutation: false },
  { id: 'issueEnterpriseExpenseProjectGrant', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/expense-project-grants', body: 'EnterpriseExpenseProjectCheck', response: 'EnterpriseExpenseProjectGrant', mutation: false },
  { id: 'readEnterpriseProjectExpensePreview', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/project-expenses/reads', body: 'EnterpriseSalesProjectExpenseQuery', response: 'EnterpriseSalesProjectExpensePreview', mutation: false },
  { id: 'readEnterpriseSalesOrderBalance', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/order-balances/reads', body: 'EnterpriseSalesOrderBalanceQuery', response: 'EnterpriseSalesOrderBalance', mutation: false },
  { id: 'issueEnterpriseOrderCancellationGrant', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/order-cancellation-grants', body: 'EnterpriseSalesOrderCancellationCheck', response: 'EnterpriseExpenseProjectGrant', mutation: false },
  { id: 'issueEnterpriseOrderAdditionGrant', method: 'post', path: '/v2/workspaces/{workspaceId}/providers/order-addition-grants', body: 'EnterpriseSalesOrderAdditionCheck', response: 'EnterpriseExpenseProjectGrant', mutation: false },
  { id: 'snapshotEnterpriseBusinessFact', method: 'post', path: '/v2/workspaces/{workspaceId}/knowledge/business-snapshots', body: 'EnterpriseSourceScope', response: 'EnterpriseKnowledgeView', mutation: true },
  { id: 'materializeEnterpriseDecision', method: 'post', path: '/v2/artifacts/decision-materials', body: 'EnterpriseArtifactDecisionMaterial', response: 'EnterpriseKnowledgeView', mutation: true },
  { id: 'listEnterpriseWorkflows', method: 'get', path: '/v2/workspaces/{workspaceId}/workflows', response: 'EnterpriseWorkflowCatalog', mutation: false },
  { id: 'publishEnterpriseWorkflow', method: 'post', path: '/v2/workspaces/{workspaceId}/workflows/versions', body: 'EnterpriseWorkflowPublish', response: 'EnterpriseWorkflowState', mutation: true },
  { id: 'readEnterpriseWorkflow', method: 'post', path: '/v2/workspaces/{workspaceId}/workflows/reads', body: 'EnterpriseWorkflowRef', response: 'EnterpriseWorkflowVersion', mutation: false },
  { id: 'selectEnterpriseWorkflow', method: 'post', path: '/v2/workspaces/{workspaceId}/workflows/{flowId}/selections', body: 'EnterpriseWorkflowSelect', response: 'EnterpriseWorkflowState', mutation: true },
  { id: 'importEnterpriseDocument', method: 'post', path: '/v2/workspaces/{workspaceId}/knowledge', body: 'EnterpriseDocumentImport', response: 'EnterpriseKnowledgeView', mutation: true },
  { id: 'readEnterpriseKnowledge', method: 'post', path: '/v2/workspaces/{workspaceId}/knowledge/reads', body: 'BusinessObjectRef', response: 'EnterpriseKnowledgeView', mutation: false },
  { id: 'searchEnterpriseKnowledge', method: 'post', path: '/v2/workspaces/{workspaceId}/knowledge/search', body: 'EnterpriseKnowledgeSearch', response: 'EnterpriseKnowledgeSearchResult', mutation: false },
  { id: 'citeEnterpriseKnowledge', method: 'post', path: '/v2/workspaces/{workspaceId}/knowledge/citations', body: 'EvidenceRef', response: 'EnterpriseKnowledgeCitation', mutation: false },
  { id: 'exportEnterpriseKnowledge', method: 'post', path: '/v2/workspaces/{workspaceId}/knowledge/exports', body: 'EnterpriseKnowledgeExport', response: 'EnterpriseKnowledgeExportResult', mutation: false },
  { id: 'shareEnterpriseKnowledge', method: 'post', path: '/v2/workspaces/{workspaceId}/knowledge/sharing', body: 'EnterpriseKnowledgeShare', response: 'EnterpriseKnowledgeSharing', mutation: true },
  { id: 'getEnterpriseDocumentControl', method: 'get', path: '/v2/workspaces/{workspaceId}/knowledge/documents/{documentId}', response: 'EnterpriseKnowledgeDocumentState', mutation: false },
  { id: 'withdrawEnterpriseDocument', method: 'post', path: '/v2/workspaces/{workspaceId}/knowledge/documents/{documentId}/withdrawals', body: 'EnterpriseKnowledgeControl', response: 'EnterpriseKnowledgeDocumentState', mutation: true },
  { id: 'freezeEnterpriseArtifact', method: 'post', path: '/v2/artifacts', body: 'EnterpriseArtifactFreeze', response: 'EnterpriseArtifactView', mutation: true },
  { id: 'getEnterpriseArtifact', method: 'get', path: '/v2/artifacts/{artifactId}', response: 'EnterpriseArtifactView', mutation: false },
  { id: 'acceptEnterpriseArtifact', method: 'post', path: '/v2/artifacts/{artifactId}/acceptances', body: 'EnterpriseArtifactAccept', response: 'EnterpriseArtifactView', mutation: true },
  { id: 'proposeEnterpriseExperience', method: 'post', path: '/v2/artifacts/{artifactId}/experiences', body: 'EnterpriseExperienceProposal', response: 'EnterpriseExperienceView', mutation: true },
  { id: 'getEnterpriseExperience', method: 'get', path: '/v2/experiences/{experienceId}', response: 'EnterpriseExperienceView', mutation: false },
  { id: 'decideEnterpriseExperience', method: 'post', path: '/v2/experiences/{experienceId}/decisions', body: 'EnterpriseExperienceDecision', response: 'EnterpriseExperienceView', mutation: true },
  { id:'adoptOperatingEvaluation',method:'post',path:'/v2/workspaces/{workspaceId}/goal-adoptions',body:'EnterpriseGoalAdopt',response:'EnterpriseGoalView',mutation:true },
  { id:'getGoalConfiguration',method:'get',path:'/v2/workspaces/{workspaceId}/goal-configuration',response:'EnterpriseGoalConfiguration',mutation:false },
  { id:'listOperatingGoals',method:'get',path:'/v2/workspaces/{workspaceId}/goals',response:'EnterpriseGoalList',mutation:false },
  { id:'createOperatingGoal',method:'post',path:'/v2/workspaces/{workspaceId}/goals',body:'EnterpriseGoalCreate',response:'EnterpriseGoalView',mutation:true },
  { id:'getOperatingGoal',method:'get',path:'/v2/goals/{goalId}',response:'EnterpriseGoalView',mutation:false },
  { id:'getOperatingGoalControlState',method:'get',path:'/v2/goals/{goalId}/control-state',response:'EnterpriseGoalControlResult',mutation:false },
  { id:'reviseOperatingGoal',method:'post',path:'/v2/goals/{goalId}/scope-revisions',body:'EnterpriseGoalRevise',response:'EnterpriseGoalView',mutation:true },
  { id:'authorizeOperatingGoal',method:'post',path:'/v2/goals/{goalId}/authorizations',body:'EnterpriseGoalAuthorize',response:'EnterpriseGoalView',mutation:true },
  { id:'commitOperatingPlan',method:'post',path:'/v2/goals/{goalId}/plans',body:'EnterpriseGoalPlanWrite',response:'EnterpriseGoalView',mutation:true },
  { id:'requestOperatingPlan',method:'post',path:'/v2/goals/{goalId}/plan-proposals',body:'EnterpriseGoalPlanningRequest',response:'EnterpriseGoalView',mutation:true },
  { id:'controlOperatingGoal',method:'post',path:'/v2/goals/{goalId}/commands',body:'EnterpriseGoalControl',response:'EnterpriseGoalControlResult',mutation:true },
  { id:'getOperatingGoalReport',method:'get',path:'/v2/goals/{goalId}/reports/{attemptId}',response:'EnterpriseGoalReportView',mutation:false },
  { id:'getEnterpriseEvaluation',method:'get',path:'/v2/evaluations/{attemptId}',response:'EnterpriseEvaluationView',mutation:false },
  { id:'getOperatingState',method:'get',path:'/v2/workspaces/{workspaceId}/operating-state',response:'EnterpriseOperatingState',mutation:false },
  { id:'writeOperatingPolicy',method:'post',path:'/v2/workspaces/{workspaceId}/operating-policies',body:'EnterpriseOperatingPolicyWrite',response:'EnterpriseOperatingPolicyView',mutation:true },
  { id:'controlOperatingPolicy',method:'post',path:'/v2/workspaces/{workspaceId}/operating-policies/{policyId}/commands',body:'EnterpriseOperatingPolicyControl',response:'EnterpriseOperatingPolicyView',mutation:true },
  { id:'submitOperatingRequest',method:'post',path:'/v2/workspaces/{workspaceId}/operating-requests',body:'EnterpriseOperatingRequest',response:'EnterpriseOperatingBatchRef',mutation:true },
  { id:'cancelOperatingBatch',method:'post',path:'/v2/workspaces/{workspaceId}/operating-batches/{batchId}/cancellations',body:'EnterpriseOperatingBatchControl',response:'EnterpriseOperatingBatchResult',mutation:true },
  { id:'subscribeOperatingBatch',method:'post',path:'/v2/workspaces/{workspaceId}/operating-batches/{batchId}/subscriptions',body:'EnterpriseOperatingBatchControl',response:'EnterpriseOperatingSubscriptionRef',mutation:true },
  { id:'getOperatingUpdates',method:'get',path:'/v2/workspaces/{workspaceId}/operating-batches/{batchId}/updates',response:'EnterpriseOperatingUpdates',mutation:false },
  { id:'getExecutionConfiguration',method:'get',path:'/v2/workspaces/{workspaceId}/execution-configuration',response:'EnterpriseExecutionConfiguration',mutation:false },
  { id:'configureExecutionSettings',method:'post',path:'/v2/workspaces/{workspaceId}/execution-settings',body:'EnterpriseExecutionSettingsWrite',response:'EnterpriseExecutionSettings',mutation:true },
  { id:'writeExecutionPolicy',method:'post',path:'/v2/workspaces/{workspaceId}/execution-policies',body:'EnterpriseExecutionPolicyWrite',response:'EnterpriseExecutionPolicyView',mutation:true },
  { id:'acceptExecutionPolicy',method:'post',path:'/v2/workspaces/{workspaceId}/execution-policies/{policyId}/acceptances',body:'EnterpriseExecutionPolicyCommand',response:'EnterpriseExecutionPolicyView',mutation:true },
  { id:'revokeExecutionPolicy',method:'post',path:'/v2/workspaces/{workspaceId}/execution-policies/{policyId}/revocations',body:'EnterpriseExecutionPolicyCommand',response:'EnterpriseExecutionPolicyView',mutation:true },
  { id:'listEnterpriseActions',method:'get',path:'/v2/workspaces/{workspaceId}/actions',response:'EnterpriseActionList',mutation:false },
  { id:'getEnterpriseAction',method:'get',path:'/v2/actions/{actionId}',response:'EnterpriseActionView',mutation:false },
  { id:'getEnterpriseExecutionApproval',method:'get',path:'/v2/approvals/{approvalId}',response:'EnterpriseExecutionApprovalView',mutation:false },
  { id:'decideEnterpriseExecutionApproval',method:'post',path:'/v2/approvals/{approvalId}/decisions',body:'EnterpriseExecutionApprovalDecision',response:'EnterpriseActionView',mutation:true },
  { id:'cancelEnterpriseAction',method:'post',path:'/v2/actions/{actionId}/cancellations',body:'EnterpriseActionControl',response:'EnterpriseActionControlResult',mutation:true },
  { id:'reconcileEnterpriseAction',method:'post',path:'/v2/actions/{actionId}/reconciliation',body:'EnterpriseActionControl',response:'EnterpriseActionView',mutation:true },
  { id:'getBusinessBalance',method:'get',path:'/v2/workspaces/{workspaceId}/business-balances/{orderId}/{asOfDate}',response:'EnterpriseOrderBalance',mutation:false },
  { id:'getBusinessProgress',method:'get',path:'/v2/workspaces/{workspaceId}/business-progress/{projectId}',response:'EnterpriseProjectProgress',mutation:false },
  { id:'getBusinessCosts',method:'get',path:'/v2/workspaces/{workspaceId}/business-costs/{projectId}',response:'EnterpriseProjectCosts',mutation:false },
  { id: 'getBusinessApproval', method: 'get', path: '/v2/workspaces/{workspaceId}/business-approvals/{approvalId}', response: 'BusinessApproval', mutation: false },
  { id: 'executeBusinessCommand', method: 'post', path: '/v2/workspaces/{workspaceId}/business/commands', body: 'EnterpriseBusinessCommand', response: 'EnterpriseBusinessObjectView', mutation: true },
  { id: 'listBusinessObjects', method: 'get', path: '/v2/workspaces/{workspaceId}/business/{objectType}', response: 'EnterpriseBusinessObjectList', mutation: false },
  { id: 'getBusinessObject', method: 'get', path: '/v2/workspaces/{workspaceId}/business/{objectType}/{objectId}', response: 'EnterpriseBusinessObjectView', mutation: false },
  { id: 'getBusinessObjectVersion', method: 'get', path: '/v2/workspaces/{workspaceId}/business/{objectType}/{objectId}/versions/{streamVersion}', response: 'EnterpriseBusinessObjectView', mutation: false },
  { id: 'recordBusinessEvidence', method: 'post', path: '/v2/workspaces/{workspaceId}/business-evidence', body: 'EnterpriseBusinessEvidenceCreate', response: 'EvidenceRef', mutation: true },
  { id: 'getBusinessEvidence', method: 'get', path: '/v2/workspaces/{workspaceId}/business-evidence/{evidenceId}', response: 'EnterpriseBusinessEvidenceView', mutation: false },
  { id: 'withdrawBusinessEvidence', method: 'post', path: '/v2/workspaces/{workspaceId}/business-evidence/{evidenceId}/withdrawals', body: 'EnterpriseBusinessEvidenceWithdraw', response: 'EnterpriseBusinessEvidenceWithdrawn', mutation: true },
  { id: 'getQuotaConfiguration', method: 'get', path: '/v2/workspaces/{workspaceId}/quota', response: 'EnterpriseQuotaConfiguration', mutation: false },
  { id: 'configureWorkspaceQuota', method: 'post', path: '/v2/workspaces/{workspaceId}/quota', body: 'EnterpriseQuotaConfigure', response: 'EnterpriseQuotaView', mutation: true },
  { id: 'getAccessConfiguration', method: 'get', path: '/v2/workspaces/{workspaceId}/access', response: 'EnterpriseAccessConfiguration', mutation: false },
  { id: 'createDepartment', method: 'post', path: '/v2/workspaces/{workspaceId}/departments', body: 'EnterpriseDepartmentCreate', response: 'EnterpriseDepartmentView', mutation: true },
  { id: 'grantBusinessRole', method: 'post', path: '/v2/workspaces/{workspaceId}/role-grants', body: 'BusinessRoleGrantCreate', response: 'BusinessRoleGrantView', mutation: true },
  { id: 'grantBusinessObject', method: 'post', path: '/v2/workspaces/{workspaceId}/object-grants', body: 'BusinessObjectGrantCreate', response: 'BusinessObjectGrantView', mutation: true },
  { id: 'revokeBusinessRole', method: 'post', path: '/v2/workspaces/{workspaceId}/role-grants/{grantId}/revocations', body: 'EnterpriseAccessRevoke', response: 'BusinessRoleGrantView', mutation: true },
  { id: 'revokeBusinessObject', method: 'post', path: '/v2/workspaces/{workspaceId}/object-grants/{grantId}/revocations', body: 'EnterpriseAccessRevoke', response: 'BusinessObjectGrantView', mutation: true },
  { id: 'enterpriseHealth', method: 'get', path: '/v2/health', response: 'EnterpriseHealthView', mutation: false },
  { id: 'createEnterpriseCliGrant', method: 'post', path: '/v2/auth/cli-grants', body: 'EnterpriseCliGrantCreate', response: 'EnterpriseCliGrantView', mutation: true },
  { id: 'enterpriseSession', method: 'get', path: '/v2/auth/session', response: 'EnterpriseSessionView', mutation: false },
  { id: 'listOrganizations', method: 'get', path: '/v2/organizations', response: 'OrganizationList', mutation: false },
  { id: 'listEnterpriseWorkspaces', method: 'get', path: '/v2/workspaces', response: 'EnterpriseWorkspaceList', mutation: false },
  { id: 'createEnterpriseWorkspace', method: 'post', path: '/v2/workspaces', body: 'EnterpriseWorkspaceCreate', response: 'EnterpriseWorkspaceView', mutation: true },
  { id: 'listOrganizationMembers', method: 'get', path: '/v2/organizations/{organizationId}/members', response: 'OrganizationMemberList', mutation: false },
  { id: 'inviteOrganizationMember', method: 'post', path: '/v2/organizations/{organizationId}/invitations', body: 'OrganizationInvitationCreate', response: 'OrganizationInvitationView', mutation: true },
  { id: 'acceptOrganizationInvitation', method: 'post', path: '/v2/organizations/{organizationId}/invitations/{memberId}/accept', body: 'OrganizationInvitationAccept', response: 'OrganizationMemberView', mutation: true },
  { id: 'commandOrganizationMember', method: 'post', path: '/v2/organizations/{organizationId}/members/{memberId}/commands', body: 'OrganizationMemberCommand', response: 'OrganizationMemberView', mutation: true },
] as const;
// Narrower than the web session. Host still applies the original object, field and role checks.
export const ENTERPRISE_CLI_OPERATIONS = {
  inspect: ['enterpriseSession', 'listEnterpriseWorkspaces', 'listOrganizationMembers', 'getQuotaConfiguration',
    'listEnterpriseActions', 'listOperatingGoals', 'getOperatingGoalControlState', 'getBusinessBalance', 'listEnterpriseWorkflows'],
  manage: ['createEnterpriseWorkspace', 'commandOrganizationMember', 'submitOperatingRequest', 'controlOperatingGoal'],
} as const;

export function createEnterpriseOpenApiDocument(): JsonObject {
  const paths: Record<string, Record<string, JsonObject>> = {};
  const failure = (description: string): JsonObject => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/EnterpriseApiError' } } } });
  for (const op of [...ENTERPRISE_HTTP_OPERATIONS, ...ENTERPRISE_SERVICE_HTTP_OPERATIONS]) {
    const parameters: JsonObject[] = [...op.path.matchAll(/\{([^}]+)\}/gu)].map(match => ({ in: 'path', name: match[1]!, required: true, schema: { type: 'string', minLength: 1 } }));
    const service = 'authentication' in op && op.authentication === 'provider_service';
    if (op.method === 'post') for (const name of service ? ['Authorization'] : op.mutation ? ['Idempotency-Key', 'X-CSRF-Token'] : ['X-CSRF-Token']) parameters.push({ in: 'header', name, required: true, schema: { type: 'string', minLength: 1 } });
    const status = op.id === 'createEnterpriseWorkspace' || op.id === 'inviteOrganizationMember' ? '201' : '200';
    paths[op.path] ??= {};
    const cli = [...ENTERPRISE_CLI_OPERATIONS.inspect, ...ENTERPRISE_CLI_OPERATIONS.manage].some(id => id === op.id);
    paths[op.path]![op.method] = { operationId: op.id, parameters, ...(service ? { security: [{ providerServiceSignature: [] }] }
      : cli ? { security: [{ enterpriseBrowserSession: [] }, { enterpriseCliSession: [] }] } : {}),
      ...('body' in op ? { requestBody: { required: true, content: { 'application/json': { schema: { $ref: `#/components/schemas/${op.body}` } } } } } : {}),
      responses: { [status]: { description: '成功', content: { 'application/json': { schema: { type: 'object', additionalProperties: false,
        required: ['data', 'traceId'], properties: { data: { $ref: `#/components/schemas/${op.response}` }, traceId: { type: 'string' } } } } } },
        '400': failure('请求格式无效'), '401': failure('登录或会话无效'), '403': failure('当前权限或跨站防护拒绝'),
        '404': failure('当前作用域不存在该对象'), '409': failure('版本或幂等键冲突'), '410': failure('资料已撤回或内容不可用'), '413': failure('请求过大'), '415': failure('正文类型无效'), '503': failure('服务不可用') } };
  }
  paths['/v2/events'] = { get: { operationId: 'enterpriseObjectEvents', security: [{ enterpriseBrowserSession: [] }],
    parameters: [...['workspaceId', 'objectType', 'objectId'].map(name => ({ name, in: 'query', required: true,
      schema: { type: 'string', minLength: 1, maxLength: 200 } })),
      { name: 'Last-Event-ID', in: 'header', required: false, schema: { type: 'string', maxLength: 87 } }],
    responses: { '200': { description: '当前可见字段发生变化时发出 refresh，使用服务器游标重连',
      content: { 'text/event-stream': { schema: { type: 'string' } } } },
      '400': failure('查询参数错误'), '401': failure('会话失效'), '403': failure('来源或会话不允许'),
      '404': failure('当前作用域不可见'), '409': failure('游标不属于当前订阅') } } };
  paths['/v2/auth/login'] = { get: { operationId: 'enterpriseLogin', parameters: [
    { name: 'organizationId', in: 'query', required: true, schema: { type: 'string' } },
    { name: 'returnTo', in: 'query', required: false, schema: { type: 'string' } }], responses: { '302': { description: '跳转至已配置 OIDC 提供方' } } } };
  paths['/v2/auth/callback'] = { get: { operationId: 'enterpriseLoginCallback', description: 'state、nonce、PKCE 和单次浏览器绑定校验；不接受业务命令',
    responses: { '303': { description: '设置 HttpOnly 会话并返回工作台' }, '401': { description: '登录校验失败' } } } };
  paths['/v2/auth/logout'] = { post: { operationId: 'enterpriseLogout', parameters: [{ in: 'header', name: 'X-CSRF-Token', required: true, schema: { type: 'string' } }],
    responses: { '204': { description: '会话已撤销' }, '403': { description: '跨站防护拒绝' } } } };
  return { openapi: '3.1.0', info: { title: 'Muniu Enterprise API', version: '0.2.0' }, paths, components: { schemas: ENTERPRISE_SCHEMAS as JsonObject,
    securitySchemes: {
      enterpriseBrowserSession: { type: 'apiKey', in: 'cookie', name: '__Host-mn-enterprise-session' },
      enterpriseCliSession: { type: 'http', scheme: 'bearer', bearerFormat: 'mncli1' },
      providerServiceSignature: { type: 'http', scheme: 'bearer', bearerFormat: 'muniu-provider-verification+jwt' } } } };
}
