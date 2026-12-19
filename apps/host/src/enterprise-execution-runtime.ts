// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { canonicalJson, actionIntentView, computeActionIntentDigest, type ActionIntent, type ActionReceipt, type Approval, type BudgetAmountV1, type BudgetAccountV1, type BusinessObjectRef, type Execution, type ExecutionAuthority, type Job, type EnterpriseContractTypes, type JsonObject } from '@mn/contracts';
import { AgentOsKernel, computeExecutionAuthorityCommitment, appendKernelEvent, createBudgetAccount, sha256, type KernelStore, type KernelTransaction } from '@mn/kernel';
import { ActionCoordinator, verifiedActionUsage, PROVIDER_ACTION_AGENT_ID, PROVIDER_ACTION_NAMESPACE, type CoordinatedAction, type ActionPolicyContext } from '@mn/business-execution';
import { AgentOsWorker, createProviderActionWorkerHandler, type WorkerLockState, type WorkerJobStore as WorkerStore, type WorkerJobHandler } from '@mn/worker';
import type { BusinessProviderContribution, BusinessProviderContext } from '@mn/plugin-sdk';
import { EnterpriseError, assertModelQuota, assertBusinessDecisionAccess, reduceIdentityEvents, reduceAccessEvents, reduceQuotaEvents, requireActor, resolveObjectAccess, type EnterpriseActor, type FieldClass } from '@mn/enterprise-services';
import { reduceBusinessEvents } from '@mn/plugin-business';
import { EnterpriseKernelBridge, ENTERPRISE_SYSTEM_PREFIX, ENTERPRISE_AGENT_PREFIX, enterpriseBudgetPrincipal } from './enterprise-kernel-bridge.js';
import type { EnterpriseEventRepository, EnterpriseSnapshot } from './enterprise-event-repository.js';
import { executionConfiguration, executionBusinessObject, executionObjectAccess, executionSourceFields, executionRelationDigest, executionPermissionDigest, type EnterpriseExecutionPolicy } from './enterprise-execution-config.js';
import { businessAccessDescriptor, enterpriseBusinessFacts } from './enterprise-business.js';
import { findSalesQuotePackage, readAcceptedSalesPreparation, readAcceptedSalesPreparationPreview, type AcceptedSalesPreparation, type SalesFollowupReceiptScope,
    type SalesQuotePackageScope, type SalesActionEnabled } from './enterprise-provider-request-registry.js';
const SCOPE = 'execution.enterprise_scope', APPROVAL_CONTEXT = 'execution.approval_context';
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value));
export interface TrustedEnterpriseActionInput {
    readonly idempotencyKey: string;
    readonly operationKey: string;
    readonly goalId: string;
    readonly nodeId: string;
    readonly attemptId: string;
    readonly responsibilityId: string;
    readonly target: BusinessObjectRef;
    readonly action: ActionIntent['action'];
    readonly preparedInputRef: string;
    readonly inputDigest: string;
    readonly expiresAt: string;
    readonly amount: BudgetAmountV1;
    readonly goalBudget: BudgetAmountV1;
    readonly businessApprovalRef?: string;
    readonly policyId?: string;
    readonly inputSources?: readonly {
        readonly reference: BusinessObjectRef;
        readonly fields: readonly string[];
    }[];
}
interface SalesActionAdmission {
    readonly workspaceId: string;
    readonly connectionId: string;
    readonly operationKey: string;
    readonly responsibilityId: string;
    readonly idempotencyKey: string;
}
type PreparedRequest = Omit<TrustedEnterpriseActionInput, 'target'> & { readonly target: ActionIntent['target'] };
interface Scope {
    readonly id: string;
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly executionId: string;
    readonly authorityId: string;
    readonly authorityCommitment: string;
    readonly digest: string;
    readonly template: {
        readonly salt: string;
        readonly owner: EnterpriseActor;
        readonly permissionDigest: string;
        readonly responsibilityId: string;
        readonly settingsVersion: number;
        readonly provider: string;
        readonly providerVersion: string;
        readonly bindingVersion: number;
        readonly capability: ActionIntent['action'];
        readonly target: ActionIntent['target'];
        readonly salesPreparation?: Pick<AcceptedSalesPreparation, 'id' | 'digest' | 'connectionId' | 'operationKey' | 'businessApprovalRef'> & { readonly preparedInputRef: string };
        readonly sources: readonly {
            readonly reference: BusinessObjectRef;
            readonly fields: readonly string[];
        }[];
        readonly expiresAt: string;
        readonly goalId: string;
        readonly amount: BudgetAmountV1;
        readonly goalBudget: BudgetAmountV1;
        readonly inputDigest: string;
        readonly policyId?: string;
        readonly policyVersion?: number;
    };
    readonly workspaceAccountId: string;
    readonly requestDigest: string;
    readonly streamVersion: number;
}
interface ApprovalContext {
    readonly id: string;
    readonly actionId: string;
    readonly actor: EnterpriseActor;
    readonly permissionDigest: string;
    readonly mode: 'manual' | 'policy';
    readonly policyId?: string;
    readonly policyVersion?: number;
    readonly streamVersion: number;
}
const permissionDigest = (snapshot: EnterpriseSnapshot, principalId: string, workspaceId: string) => executionPermissionDigest(snapshot.records, principalId, workspaceId);
export class EnterpriseExecutionRuntime {
    readonly bridge: EnterpriseKernelBridge;
    readonly kernel: AgentOsKernel;
    readonly coordinator: ActionCoordinator;
    private readonly now: () => string;
    constructor(readonly options: {
        store: KernelStore;
        repository: EnterpriseEventRepository;
        now?: () => string;
        enableFollowupExecution?: boolean;
        enableQuoteExecution?: boolean;
        salesActionEnabled?: SalesActionEnabled;
        resolveProvider: (tenantId: string, workspaceId: string, providerId: string) => Promise<BusinessProviderContribution>;
        usageForReceipt: (receipt: ActionReceipt, action: CoordinatedAction) => BudgetAmountV1;
    }) {
        this.now = options.now ?? (() => new Date().toISOString());
        this.bridge = new EnterpriseKernelBridge(options);
        this.kernel = new AgentOsKernel(this.bridge.store, { now: this.now });
        this.coordinator = new ActionCoordinator({ store: this.bridge.store, kernel: this.kernel, now: this.now, assertCurrent: (tx, context) => {
                const check = () => this.admit(tx, context);
                check();
                if (!(context.phase === 'cancel' && context.lease))
                    tx.beforeCommit!(check);
            } });
    }
    private actor(snapshot: EnterpriseSnapshot, actor: EnterpriseActor): void { if (actor.tenantId !== snapshot.tenantId || actor.principalId.startsWith(ENTERPRISE_SYSTEM_PREFIX) || actor.principalId.startsWith(ENTERPRISE_AGENT_PREFIX))
        throw new EnterpriseError('EXECUTION_PRINCIPAL_INVALID'); requireActor(reduceIdentityEvents(snapshot.records), actor, false, this.now()); }
    private scope(tx: KernelTransaction, executionId: string): Scope { const scope = tx.getProjection<Scope>(SCOPE, executionId); if (!scope || sha256(scope.template) !== scope.digest)
        throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 503); const authority = tx.getProjection<ExecutionAuthority>('authority', scope.authorityId); if (!authority || authority.executionId !== executionId || authority.commitment !== scope.authorityCommitment || computeExecutionAuthorityCommitment(authority) !== scope.authorityCommitment || !authority.dataScopes.some(r => r.namespace === SCOPE && r.resourceId === scope.id && r.digest === scope.digest))
        throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 503); return scope; }
    private getAction(tx: KernelTransaction, tenantId: string, id: string): CoordinatedAction { const action = tx.getProjection<CoordinatedAction>(PROVIDER_ACTION_NAMESPACE, id); if (!action || action.tenantId !== tenantId)
        throw new EnterpriseError('ACTION_NOT_FOUND', 404); return action; }
    private readScope(tx: KernelTransaction, scope: Scope, actor: EnterpriseActor, supplied?: EnterpriseSnapshot): void { const snapshot = supplied ?? this.bridge.snapshot(tx); this.actor(snapshot, actor);
        if ('provider' in scope.template.target) this.targetAccess(tx, snapshot, scope, actor, 'read', false);
        for (const source of scope.template.sources) {
        const object = executionBusinessObject(snapshot.records, source.reference, false);
        executionObjectAccess(snapshot.records, actor, object, 'read', source.fields, this.now());
    } }
    private salesTargetAccess(snapshot: EnterpriseSnapshot, actor: EnterpriseActor, preparation: AcceptedSalesPreparation,
        operation: 'read' | 'write' | 'execution_approve'): string | undefined {
        this.actor(snapshot, actor);
        const resource = preparation.resource, quote = preparation.action === 'issue_quote_package', members = reduceIdentityEvents(snapshot.records).members;
        const required: readonly FieldClass[] = quote ? ['public', 'price'] : ['public'];
        const principalFor = (identity: typeof resource.ownerIdentity) => {
            const matching = identity ? [...members.values()].filter(member => member.issuer === identity.issuer && member.subject === identity.subject) : [];
            if (matching.length > 1) throw new EnterpriseError('FEDERATION_IDENTITY_AMBIGUOUS', 503);
            return matching[0]?.id;
        };
        const check = (subject: Pick<typeof resource, 'reference' | 'ownerIdentity' | 'departmentId' | 'orderId'>, permission: typeof operation) => {
            const { reference, ownerIdentity, departmentId, orderId } = subject;
            if (departmentId !== null || orderId !== null || reference.provider !== 'sales' || reference.tenantId !== preparation.tenantId
                || reference.workspaceId !== preparation.workspaceId) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
            const ownerPrincipalId = principalFor(ownerIdentity);
            const descriptor = { tenantId: reference.tenantId, workspaceId: reference.workspaceId, objectType: reference.objectType,
                objectId: reference.objectId, fieldClasses: {}, ...(ownerPrincipalId ? { ownerPrincipalId } : {}) };
            const fields = resolveObjectAccess(snapshot.records, actor, descriptor, permission, this.now());
            if (required.some(field => !fields.has(field))) throw new EnterpriseError('FIELD_ACCESS_DENIED');
        };
        check(resource, 'read');
        if (operation !== 'read') check(resource, operation);
        if (quote) {
            if (!('quoteMakerIdentity' in resource)) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
            const { currentCustomer, historicalCustomer } = resource.customerRelations;
            check(currentCustomer, 'read');
            if (canonicalJson(historicalCustomer) !== canonicalJson(currentCustomer)) check(historicalCustomer, 'read');
            return principalFor(resource.quoteMakerIdentity);
        }
        return undefined;
    }
    private targetAccess(tx: KernelTransaction, snapshot: EnterpriseSnapshot, scope: Scope, actor: EnterpriseActor,
        operation: 'read' | 'write' | 'execution_approve', exact: boolean) {
        const { target, salesPreparation } = scope.template;
        if (!('provider' in target)) {
            const object = executionBusinessObject(snapshot.records, target, exact);
            executionObjectAccess(snapshot.records, actor, object, operation, executionSourceFields(target.objectType), this.now());
            return typeof object.value.preparedByPrincipalId === 'string' ? object.value.preparedByPrincipalId : undefined;
        }
        if (target.provider !== 'sales' || !salesPreparation) throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
        const prepared = readAcceptedSalesPreparation(tx, { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
            connectionId: salesPreparation.connectionId, operationKey: salesPreparation.operationKey });
        if (prepared.id !== salesPreparation.id || prepared.digest !== salesPreparation.digest || canonicalJson(prepared.target) !== canonicalJson(target)
            || prepared.action !== scope.template.capability || prepared.businessApprovalRef !== salesPreparation.businessApprovalRef || prepared.principalId !== scope.template.owner.principalId
            || prepared.sessionEpoch !== scope.template.owner.sessionEpoch || prepared.providerBindingVersion !== scope.template.bindingVersion
            || prepared.prepared.expiresAt !== scope.template.expiresAt || prepared.prepared.preparedInputRef !== salesPreparation.preparedInputRef
            || prepared.prepared.inputDigest !== scope.template.inputDigest) {
            throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
        }
        return this.salesTargetAccess(snapshot, actor, prepared, operation);
    }
    private assertSalesExecutionConfigured(tx: KernelTransaction, snapshot: EnterpriseSnapshot, scope: Scope): void {
        const quote = scope.template.capability === 'issue_quote_package', preparation = scope.template.salesPreparation;
        const binding = executionConfiguration(snapshot.records, scope.workspaceId).binding;
        const entry = binding?.bindings.find(candidate => candidate.objectType === scope.template.target.objectType);
        const enabled = this.options.salesActionEnabled?.(scope.tenantId, scope.workspaceId, scope.template.capability)
            ?? (quote ? this.options.enableQuoteExecution : this.options.enableFollowupExecution);
        if (enabled !== true || !preparation || scope.template.provider !== 'sales'
            || binding?.mode !== 'sales' || binding.streamVersion !== scope.template.bindingVersion || entry?.provider !== 'sales'
            || !entry.allowedActions.includes(scope.template.capability) || !entry.supportedPorts.includes('prepareAction')
            || !entry.supportedPorts.includes('executeAction') || !entry.supportedPorts.includes('getReceipt')) {
            throw new EnterpriseError(quote ? 'SALES_QUOTE_EXECUTION_UNCONFIGURED' : 'SALES_EXECUTION_UNCONFIGURED', 503);
        }
        if (quote) {
            const accepted = readAcceptedSalesPreparation(tx, { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
                connectionId: preparation.connectionId, operationKey: preparation.operationKey });
            if (accepted.digest !== preparation.digest || !accepted.prepared.document?.byteLength) throw new EnterpriseError('SALES_QUOTE_DOCUMENT_REQUIRED', 409);
        }
    }
    private validateRequest(snapshot: EnterpriseSnapshot, actor: EnterpriseActor, input: TrustedEnterpriseActionInput) {
        this.actor(snapshot, actor);
        const workspaceId = input.target.workspaceId;
        if (input.target.tenantId !== actor.tenantId)
            throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
        const target = executionBusinessObject(snapshot.records, input.target), fields = executionSourceFields(input.target.objectType);
        if (!fields.length || (input.action === 'issue_quote_package' ? input.target.objectType !== 'quote_version' : !['customer', 'opportunity'].includes(input.target.objectType)))
            throw new EnterpriseError('ACTION_TARGET_UNSUPPORTED', 409);
        executionObjectAccess(snapshot.records, actor, target, 'write', fields, this.now());
        const configuration = executionConfiguration(snapshot.records, workspaceId), role = configuration.settings?.responsibilities.find(r => r.id === input.responsibilityId), binding = configuration.binding;
        if (!role?.capabilities.includes(input.action))
            throw new EnterpriseError('RESPONSIBILITY_UNAVAILABLE', 409);
        const sources = [{ reference: input.target, fields }, ...input.inputSources ?? []];
        for (const source of sources) {
            if (source.reference.tenantId !== actor.tenantId || source.reference.workspaceId !== workspaceId)
                throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
            const object = executionBusinessObject(snapshot.records, source.reference);
            const descriptor = businessAccessDescriptor(object);
            if (source.fields.some(field => !descriptor.fieldClasses[field] || !role.fieldClasses.includes(descriptor.fieldClasses[field]!)))
                throw new EnterpriseError('RESPONSIBILITY_FIELD_DENIED');
            executionObjectAccess(snapshot.records, actor, object, 'read', source.fields, this.now());
        }
        const entry = binding?.bindings.find(b => b.objectType === input.target.objectType);
        if (!binding || !entry || !entry.allowedActions.includes(input.action) || !['executeAction', 'getReceipt'].every(port => entry.supportedPorts.includes(port as never)))
            throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
        if (input.amount.currency !== 'CNY' || input.goalBudget.currency !== 'CNY' || input.amount.tokens > input.goalBudget.tokens || BigInt(input.amount.costMinorUnits) > BigInt(input.goalBudget.costMinorUnits))
            throw new EnterpriseError('EXECUTION_BUDGET_INVALID', 400);
        if (input.amount.tokens !== 0 || input.amount.costMinorUnits !== '0' || input.goalBudget.tokens !== 0 || input.goalBudget.costMinorUnits !== '0') assertModelQuota(snapshot.records, actor, workspaceId, { tokens: Math.max(input.goalBudget.tokens, 1), costMinorUnits: input.goalBudget.costMinorUnits, expiresAt: input.expiresAt, purpose: 'goal' }, this.now());
        if (input.action === 'issue_quote_package') {
            if (!input.businessApprovalRef || target.value.approvalId !== input.businessApprovalRef || !['approved', 'accepted'].includes(String(target.value.status)) || Date.parse(String(target.value.validUntil)) < Date.parse(input.expiresAt))
                throw new EnterpriseError('BUSINESS_APPROVAL_REQUIRED', 409);
        }
        return { target, fields, sources, configuration, role, binding, entry };
    }
    private policy(snapshot: EnterpriseSnapshot, actor: EnterpriseActor, data: Pick<Scope['template'], 'policyId' | 'responsibilityId' | 'capability' | 'target' | 'expiresAt' | 'sources'>, exact = true): EnterpriseExecutionPolicy | undefined {
        if (!data.policyId)
            return undefined;
        if (data.capability === 'issue_quote_package' || 'provider' in data.target)
            throw new EnterpriseError('POLICY_ACTION_NOT_ALLOWED');
        const policy = executionConfiguration(snapshot.records, data.target.workspaceId).policies.get(data.policyId);
        if (!policy || policy.status !== 'active')
            throw new EnterpriseError('POLICY_NOT_ACTIVE', 409);
        if (policy.responsiblePrincipalId !== actor.principalId || policy.action !== data.capability || policy.responsibilityId !== data.responsibilityId || policy.target.objectType !== data.target.objectType || policy.target.objectId !== data.target.objectId || policy.target.tenantId !== actor.tenantId || policy.target.workspaceId !== data.target.workspaceId)
            throw new EnterpriseError('POLICY_SCOPE_MISMATCH');
        if (policy.acceptedEpoch !== actor.sessionEpoch || policy.acceptedPermissionDigest !== permissionDigest(snapshot, actor.principalId, data.target.workspaceId))
            throw new EnterpriseError('POLICY_ACCEPTANCE_STALE');
        if (Date.parse(policy.validUntil) <= Date.parse(this.now()) || Date.parse(data.expiresAt) > Date.parse(policy.validUntil))
            throw new EnterpriseError('POLICY_EXPIRED', 409);
        const configuration = executionConfiguration(snapshot.records, data.target.workspaceId), entry = configuration.binding?.bindings.find(b => b.objectType === data.target.objectType);
        if (configuration.binding?.streamVersion !== policy.providerBindingVersion || entry?.provider !== policy.providerId)
            throw new EnterpriseError('PROVIDER_BINDING_CHANGED', 409);
        const target = executionBusinessObject(snapshot.records, data.target, exact), fields = executionSourceFields(data.target.objectType);
        if (executionRelationDigest(target, policy.relationSalt) !== policy.relationDigest || data.sources.some(s => s.reference.objectId !== data.target.objectId || s.reference.objectType !== data.target.objectType || s.fields.some(field => !fields.includes(field))))
            throw new EnterpriseError('POLICY_SCOPE_MISMATCH');
        executionObjectAccess(snapshot.records, actor, target, 'execution_approve', fields, this.now());
        return policy;
    }
    private policyCounterId(workspaceId: string, policyId: string): string { return canonicalJson([workspaceId, policyId]); }
    private reservePolicy(tx: KernelTransaction, scope: Scope, action: CoordinatedAction, policy: EnterpriseExecutionPolicy): void {
        if (tx.getProjection('execution.policy_use', action.id))
            return;
        const id = this.policyCounterId(scope.workspaceId, policy.id), current = tx.getProjection<{
            count: number;
            streamVersion: number;
        }>('execution.policy_counter', id);
        if ((current?.count ?? 0) >= policy.maxActions)
            throw new EnterpriseError('POLICY_LIMIT_REACHED', 409);
        this.record(tx, 'execution.policy_counter', id, { id, workspaceId: scope.workspaceId, policyId: policy.id, count: (current?.count ?? 0) + 1, streamVersion: (current?.streamVersion ?? 0) + 1 }, 'policy.usage_recorded', ENTERPRISE_SYSTEM_PREFIX + 'policy', current?.streamVersion ?? 0);
        this.record(tx, 'execution.policy_use', action.id, { id: action.id, workspaceId: scope.workspaceId, policyId: policy.id, policyVersion: policy.streamVersion, streamVersion: 1 }, 'policy.action_reserved', ENTERPRISE_SYSTEM_PREFIX + 'policy');
    }
    private businessApproval(snapshot: EnterpriseSnapshot, scope: Scope, action: ActionIntent): void {
        if (action.action !== 'issue_quote_package')
            return;
        if (scope.template.salesPreparation) {
            if (!action.businessApprovalRef || action.businessApprovalRef !== scope.template.salesPreparation.businessApprovalRef) throw new EnterpriseError('BUSINESS_APPROVAL_REQUIRED', 409);
            return;
        }
        const object = executionBusinessObject(snapshot.records, action.target as BusinessObjectRef), state = reduceBusinessEvents(enterpriseBusinessFacts(snapshot.records, scope.tenantId, scope.workspaceId)), approval = state.approvals.get(String(action.businessApprovalRef));
        if (!approval || approval.id !== object.value.approvalId || approval.decision !== 'approve' || (approval.subjectRef as unknown as BusinessObjectRef).objectId !== object.reference.objectId || !['approved', 'accepted'].includes(String(object.value.status)) || Date.parse(String(object.value.validUntil)) <= Date.parse(this.now()))
            throw new EnterpriseError('BUSINESS_APPROVAL_REQUIRED', 409);
        const approver = reduceIdentityEvents(snapshot.records).members.get(String(approval.approvedByPrincipalId));
        if (!approver)
            throw new EnterpriseError('MEMBER_UNAVAILABLE');
        assertBusinessDecisionAccess(snapshot.records, { tenantId: scope.tenantId, principalId: approver.id, sessionEpoch: approver.sessionEpoch }, { ...businessAccessDescriptor(object), approvalFields: ['lines', 'totalMinor', 'validUntil'] }, String(object.value.preparedByPrincipalId), this.now());
    }
    private admit(tx: KernelTransaction, context: ActionPolicyContext, supplied?: EnterpriseSnapshot): void {
        const inflight = context.phase === 'inflight';
        const snapshot = supplied ?? this.bridge.snapshot(tx), scope = this.scope(tx, context.execution.id), data = scope.template;
        if (context.action.tenantId !== scope.tenantId || context.action.workspaceId !== scope.workspaceId || context.action.authorityRevisionId !== scope.authorityId || context.action.action !== data.capability || context.action.provider !== data.provider || canonicalJson(context.action.target) !== canonicalJson(data.target) || context.action.inputDigest !== data.inputDigest)
            throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 503);
        if (data.salesPreparation) {
            if (context.action.operationKey !== data.salesPreparation.operationKey || context.action.preparedInputRef !== data.salesPreparation.preparedInputRef
                || context.action.providerBindingVersion !== data.bindingVersion || context.action.expiresAt !== data.expiresAt) throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
            if (context.phase === 'queue' || context.phase === 'dispatch' || context.phase === 'reconcile' || inflight) this.assertSalesExecutionConfigured(tx, snapshot, scope);
        }
        if (context.phase === 'cancel' && context.lease) {
            if (context.actorId !== 'worker:' + context.lease.workerId)
                throw new EnterpriseError('EXECUTION_PRINCIPAL_INVALID');
            return;
        }
        const callerMember = reduceIdentityEvents(snapshot.records).members.get(context.actorId);
        if (!callerMember)
            throw new EnterpriseError('MEMBER_UNAVAILABLE');
        const caller = { tenantId: scope.tenantId, principalId: callerMember.id, sessionEpoch: callerMember.sessionEpoch };
        if (context.phase === 'reconcile' && data.salesPreparation && caller.principalId === data.owner.principalId
            && caller.sessionEpoch !== data.owner.sessionEpoch) throw new EnterpriseError('EXECUTION_PRINCIPAL_INVALID');
        if (['read', 'cancel', 'reconcile'].includes(context.phase)) {
            if (context.phase === 'cancel' && caller.principalId === data.owner.principalId) {
                this.actor(snapshot, caller);
                return;
            }
            this.readScope(tx, scope, caller, snapshot);
            if (context.phase === 'reconcile' || context.phase === 'cancel')
                this.targetAccess(tx, snapshot, scope, caller, 'execution_approve', false);
            return;
        }
        this.actor(snapshot, data.owner);
        if (permissionDigest(snapshot, data.owner.principalId, scope.workspaceId) !== data.permissionDigest)
            throw new EnterpriseError('EXECUTION_AUTHORIZATION_CHANGED');
        const configuration = executionConfiguration(snapshot.records, scope.workspaceId), role = configuration.settings?.responsibilities.find(r => r.id === data.responsibilityId);
        if (configuration.settings?.streamVersion !== data.settingsVersion || !role?.capabilities.includes(data.capability))
            throw new EnterpriseError('RESPONSIBILITY_CHANGED', 409);
        if (configuration.binding?.streamVersion !== data.bindingVersion)
            throw new EnterpriseError('PROVIDER_BINDING_CHANGED', 409);
        if (Date.parse(data.expiresAt) <= Date.parse(this.now()))
            throw new EnterpriseError('EXECUTION_AUTHORITY_EXPIRED', 409);
        for (const source of data.sources) {
            const object = executionBusinessObject(snapshot.records, source.reference, !inflight);
            executionObjectAccess(snapshot.records, data.owner, object, 'read', source.fields, this.now());
        }
        this.targetAccess(tx, snapshot, scope, data.owner, 'write', !inflight);
        const zeroUsage = data.amount.tokens === 0 && data.amount.costMinorUnits === '0' && data.goalBudget.tokens === 0 && data.goalBudget.costMinorUnits === '0';
        if (!zeroUsage) {
            assertModelQuota(snapshot.records, data.owner, scope.workspaceId, { tokens: Math.max(data.amount.tokens, 1), costMinorUnits: data.amount.costMinorUnits, expiresAt: data.expiresAt, purpose: 'goal' }, this.now());
            const root = tx.getProjection<BudgetAccountV1>('budget.account', scope.workspaceAccountId), quota = reduceQuotaEvents(snapshot.records).workspaces.get(scope.workspaceId)!;
            if (!root || BigInt(root.spentTokens) + BigInt(root.heldTokens) > BigInt(quota.tokens) || BigInt(root.spentCostMinorUnits) + BigInt(root.heldCostMinorUnits) > BigInt(quota.costMinorUnits)) throw new EnterpriseError('WORKSPACE_BUDGET_EXCEEDED', 409);
        }
        if (!inflight) this.businessApproval(snapshot, scope, context.action);
        if (data.policyId) {
            const policy = this.policy(snapshot, data.owner, data, !inflight)!;
            if (policy.streamVersion !== data.policyVersion)
                throw new EnterpriseError('POLICY_CHANGED', 409);
            const counter = tx.getProjection<{
                count: number;
            }>('execution.policy_counter', this.policyCounterId(scope.workspaceId, policy.id)), used = tx.getProjection('execution.policy_use', context.action.id);
            if ((counter?.count ?? 0) > (used ? policy.maxActions : policy.maxActions - 1))
                throw new EnterpriseError('POLICY_LIMIT_REACHED', 409);
        }
        if (context.phase === 'queue' || context.phase === 'dispatch' || inflight) {
            const approval = context.action.executionApprovalRef && tx.getProjection<Approval>('approval', context.action.executionApprovalRef), record = approval && tx.getProjection<ApprovalContext>(APPROVAL_CONTEXT, approval.id);
            if (!approval || !record || record.actionId !== context.action.id || record.actor.principalId !== approval.decidedBy)
                throw new EnterpriseError('EXECUTION_APPROVAL_REQUIRED', 409);
            if (record.mode === 'policy' && (!data.policyId || record.policyId !== data.policyId || record.policyVersion !== data.policyVersion || context.action.action === 'issue_quote_package'))
                throw new EnterpriseError('POLICY_SCOPE_MISMATCH');
            this.actor(snapshot, record.actor);
            if (permissionDigest(snapshot, record.actor.principalId, scope.workspaceId) !== record.permissionDigest)
                throw new EnterpriseError('APPROVER_AUTHORIZATION_CHANGED');
            this.readScope(tx, scope, record.actor, snapshot);
            const maker = this.targetAccess(tx, snapshot, scope, record.actor, 'execution_approve', !inflight);
            if (context.action.action === 'issue_quote_package' && [data.owner.principalId, maker].includes(record.actor.principalId)) {
                throw new EnterpriseError('SEPARATION_OF_DUTIES_REQUIRED');
            }
        }
    }
    async providerActor(context: BusinessProviderContext): Promise<EnterpriseActor> {
        return this.bridge.store.transact(context.tenantId, tx => {
            const snapshot = this.bridge.snapshot(tx);
            let actor: EnterpriseActor;
            if (context.principalSessionEpoch !== undefined) actor = { tenantId: context.tenantId, principalId: context.principalId, sessionEpoch: context.principalSessionEpoch };
            else {
                const authority = context.authorityRevisionId && tx.getProjection<ExecutionAuthority>('authority', context.authorityRevisionId);
                if (!authority) throw new EnterpriseError('PROVIDER_AUTH_CONTEXT_REQUIRED');
                const scope = this.scope(tx, authority.executionId);
                if (scope.workspaceId !== context.workspaceId || scope.template.owner.principalId !== context.principalId) throw new EnterpriseError('PROVIDER_CONTEXT_MISMATCH');
                actor = scope.template.owner;
            }
            this.actor(snapshot, actor);
            tx.beforeCommit!(() => this.actor(snapshot, actor));
            return actor;
        });
    }
    assertProviderExecution(tx: KernelTransaction, records: EnterpriseSnapshot['records'], intent: ActionIntent, context: BusinessProviderContext): void {
        const action = this.getAction(tx, context.tenantId, intent.id);
        if (action.status !== 'committed' || action.cancelRequestedAt || context.signal.aborted) throw new EnterpriseError('PROVIDER_EXECUTION_NOT_COMMITTED', 409);
        const committed = actionIntentView(action);
        if (context.workspaceId !== action.workspaceId || context.authorityRevisionId !== action.authorityRevisionId
            || canonicalJson(intent) !== canonicalJson(committed) || computeActionIntentDigest(committed) !== action.actionDigest) {
            throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
        }
        const execution = tx.getProjection<Execution>('execution', action.executionId);
        if (!execution || execution.status !== 'running' || execution.initiatedBy !== context.principalId) throw new EnterpriseError('EXECUTION_PRINCIPAL_INVALID');
        const lease = context.executionLease, job = action.jobId && tx.getProjection<Job>('job', action.jobId);
        if (!lease || !job || lease.jobId !== action.jobId || job.payload.actionId !== action.id || job.payload.executionId !== action.executionId || job.payload.generation !== action.generation || !tx.assertJobLease) throw new EnterpriseError('ACTION_LEASE_REQUIRED', 409);
        tx.assertJobLease({ ...lease, occurredAt: this.now() });
        this.admit(tx, { action: committed, execution, actorId: context.principalId, phase: 'dispatch', lease: { ...lease, occurredAt: this.now() } }, { tenantId: context.tenantId, records, revision: 0, position: 0 });
    }
    resolveLeasedSalesExecutionInTransaction(tx: KernelTransaction, records: EnterpriseSnapshot['records'], lease: NonNullable<BusinessProviderContext['executionLease']>,
        intent: EnterpriseContractTypes['EnterpriseSalesExecutionRequest']['body']) {
        const action = this.getAction(tx, intent.tenantId, intent.id), scope = this.scope(tx, action.executionId);
        const preparation = scope.template.salesPreparation, actor = scope.template.owner;
        if (!preparation || action.provider !== 'sales' || actor.tenantId !== intent.tenantId) throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
        this.assertProviderExecution(tx, records, intent, { tenantId: actor.tenantId, workspaceId: scope.workspaceId, principalId: actor.principalId,
            authorityRevisionId: scope.authorityId, executionLease: lease, signal: new AbortController().signal });
        const job = tx.getProjection<Job>('job', lease.jobId);
        if (!job?.leaseExpiresAt || !Number.isFinite(Date.parse(job.leaseExpiresAt))) throw new EnterpriseError('ACTION_LEASE_REQUIRED', 409);
        const expiresAt = new Date(Math.min(Date.parse(job.leaseExpiresAt), Date.parse(action.expiresAt))).toISOString();
        const common = { actor, workspaceId: scope.workspaceId, connectionId: preparation.connectionId, expiresAt };
        if (intent.action !== 'issue_quote_package') return common;
        const approved = tx.getProjection<ApprovalContext>(APPROVAL_CONTEXT, intent.executionApprovalRef);
        if (!approved || approved.mode !== 'manual') throw new EnterpriseError('EXECUTION_APPROVAL_REQUIRED', 409);
        const approver = requireActor(reduceIdentityEvents(records), approved.actor, false, this.now());
        return { ...common, approval: { approvalId: approved.id, actionDigest: action.actionDigest,
            identity: { issuer: approver.issuer, subject: approver.subject, sessionEpoch: approved.actor.sessionEpoch } } };
    }
    resolveSalesFollowupReceiptInTransaction(tx: KernelTransaction, records: EnterpriseSnapshot['records'], context: SalesFollowupReceiptScope, operationKey: string) {
        const { tenantId, workspaceId, principalId, sessionEpoch, authorityRevisionId } = context;
        const id = 'action:' + sha256([tenantId, operationKey]), action = this.getAction(tx, tenantId, id), scope = this.scope(tx, action.executionId);
        const { salesPreparation, owner, target } = scope.template;
        if (!salesPreparation || !('provider' in target) || target.provider !== 'sales' || (target.objectType !== 'customer' && target.objectType !== 'opportunity' && target.objectType !== 'quote_version')
            || action.provider !== 'sales' || action.operationKey !== operationKey || salesPreparation.operationKey !== operationKey || scope.workspaceId !== workspaceId
            || scope.authorityId !== authorityRevisionId || owner.principalId === principalId && owner.sessionEpoch !== sessionEpoch) {
            throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
        }
        if (!['committed', 'needs_reconciliation', 'settled'].includes(action.status)) throw new EnterpriseError('ACTION_RECONCILIATION_REQUIRED', 409);
        const execution = tx.getProjection<Execution>('execution', action.executionId), snapshot = { tenantId, records, revision: 0, position: 0 };
        if (!execution) throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
        const actor = { tenantId, principalId, sessionEpoch };
        this.actor(snapshot, actor);
        this.admit(tx, { action: actionIntentView(action), execution, actorId: principalId, phase: 'reconcile' }, snapshot);
        return { actor, workspaceId, connectionId: salesPreparation.connectionId, target: { ...target, provider: 'sales' as const,
            objectType: target.objectType } };
    }
    private record(tx: KernelTransaction, namespace: string, id: string, value: unknown, type: string, actorId: string, version = 0): void { const scope = this.bridge.snapshot(tx); tx.putProjection(namespace, id, json(value)); appendKernelEvent(tx, { tenantId: scope.tenantId, aggregateType: namespace, aggregateId: id, expectedStreamVersion: version, type, actorId, generation: 0, correlationId: id, publicPayload: {} }); }
    private requestPreparedAction(tx: KernelTransaction, input: PreparedRequest, template: Scope['template'],
        requestDigest: string, policy?: EnterpriseExecutionPolicy): CoordinatedAction {
        const actor = template.owner, workspaceId = input.target.workspaceId;
        const actionId = 'action:' + sha256([actor.tenantId, input.operationKey]), scopeId = 'scope:' + sha256([actor.tenantId, input.operationKey]);
        const root = createBudgetAccount(tx, { tenantId: actor.tenantId, workspaceId, principalId: enterpriseBudgetPrincipal(workspaceId), occurredAt: this.now(),
            scope: { namespace: 'enterprise.workspace_budget', resourceId: workspaceId }, limit: { tokens: Number.MAX_SAFE_INTEGER, costMinorUnits: '9'.repeat(30), currency: 'CNY' }, expiresAt: '9999-12-31T23:59:59.999Z' });
        const account = createBudgetAccount(tx, { tenantId: actor.tenantId, workspaceId, principalId: actor.principalId, occurredAt: this.now(),
            scope: { namespace: 'goal', resourceId: input.goalId }, parentAccountId: root.id, limit: input.goalBudget, expiresAt: input.expiresAt });
        const digest = sha256(template), toolId = 'provider.' + template.provider + '.' + input.action;
        const thread = this.kernel.createThreadInTransaction(tx, actor.tenantId, actor.principalId, 'enterprise-thread:' + input.goalId, { workspaceId, pluginId: 'business', subject: '企业工作' });
        const executionPrincipalId = ENTERPRISE_AGENT_PREFIX + sha256([actor.tenantId, input.goalId]);
        const execution = this.kernel.createExecutionInTransaction(tx, actor.tenantId, actor.principalId, 'enterprise-execution:' + actionId, {
            workspaceId, threadId: thread.id, pluginId: 'business', agentDefinitionId: PROVIDER_ACTION_AGENT_ID, modelBindingId: 'none', executionPrincipalId,
            authority: { workspaceId, principalId: executionPrincipalId, toolIds: [toolId],
                dataScopes: [{ namespace: `provider.${template.provider}.${input.target.objectType}`, resourceId: input.target.objectId, digest: input.target.digest }, { namespace: SCOPE, resourceId: scopeId, digest }],
                autoAllowedEffects: [], budget: { maxTokens: input.amount.tokens, maxCostMinorUnits: input.amount.costMinorUnits, currency: 'CNY', maxDurationMs: Date.parse(input.expiresAt) - Date.parse(this.now()), maxSubagents: 0, maxSubagentDepth: 0 } } });
        const authority = tx.getProjection<ExecutionAuthority>('authority', execution.authorityId)!;
        const scope: Scope = { id: scopeId, tenantId: actor.tenantId, workspaceId, executionId: execution.id, authorityId: authority.id, authorityCommitment: authority.commitment,
            digest, template, workspaceAccountId: root.id, requestDigest, streamVersion: 1 };
        this.record(tx, SCOPE, execution.id, scope, 'execution.scope_bound', actor.principalId);
        this.coordinator.prepareInTransaction(tx, { id: actionId, tenantId: actor.tenantId, workspaceId, operationKey: input.operationKey, goalId: input.goalId,
            nodeId: input.nodeId, attemptId: input.attemptId, generation: 1, provider: template.provider, action: input.action, target: input.target, authorityRevisionId: authority.id,
            providerBindingVersion: template.bindingVersion, preparedInputRef: input.preparedInputRef, inputDigest: input.inputDigest, expiresAt: input.expiresAt,
            ...(input.businessApprovalRef ? { businessApprovalRef: input.businessApprovalRef } : {}) },
        { executionId: execution.id, actorId: actor.principalId, accountId: account.id, idempotencyKey: actor.principalId + ':' + input.idempotencyKey, toolId, toolVersion: template.providerVersion, amount: input.amount });
        const approval = this.coordinator.requestApprovalInTransaction(tx, actor.tenantId, actionId);
        if (policy) {
            this.reservePolicy(tx, scope, this.getAction(tx, actor.tenantId, actionId), policy);
            this.kernel.decideApprovalInTransaction(tx, actor.tenantId, actor.principalId, 'policy:' + actionId, approval.id, approval.streamVersion, 'approve_once');
            const record: ApprovalContext = { id: approval.id, actionId, actor, permissionDigest: template.permissionDigest, mode: 'policy',
                policyId: policy.id, policyVersion: policy.streamVersion, streamVersion: 1 };
            this.record(tx, APPROVAL_CONTEXT, approval.id, record, 'approval.enterprise_policy_applied', ENTERPRISE_SYSTEM_PREFIX + 'policy');
            this.coordinator.enqueueInTransaction(tx, actor.tenantId, actionId);
        }
        return this.getAction(tx, actor.tenantId, actionId);
    }
    private replayPreparedAction(tx: KernelTransaction, actor: EnterpriseActor, prior: CoordinatedAction,
        idempotencyKey: string, requestDigest: string): CoordinatedAction {
        const scope = this.scope(tx, prior.executionId), check = () => this.readScope(tx, scope, actor);
        check();
        tx.beforeCommit!(check);
        if (scope.requestDigest !== requestDigest) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
        const reservation = tx.getProjection<{ accountId: string }>('budget.reservation', prior.reservationId);
        if (!reservation) throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
        const { streamVersion: _v, status: _s, reservationId: _r, executionApprovalRef: _a, ...prepared } = actionIntentView(prior);
        return this.coordinator.prepareInTransaction(tx, prepared, { executionId: prior.executionId, actorId: actor.principalId,
            accountId: reservation.accountId, idempotencyKey: actor.principalId + ':' + idempotencyKey, toolId: prior.toolId, toolVersion: prior.toolVersion, amount: scope.template.amount });
    }
    async prepare(actor: EnterpriseActor, input: TrustedEnterpriseActionInput): Promise<CoordinatedAction> {
        const actionId = 'action:' + sha256([actor.tenantId, input.operationKey]);
        const { idempotencyKey: _key, ...semantic } = input;
        const requestDigest = sha256([actor.principalId, semantic]);
        const replay = await this.bridge.store.transact(actor.tenantId, tx => {
            this.actor(this.bridge.snapshot(tx), actor);
            const prior = tx.getProjection<CoordinatedAction>(PROVIDER_ACTION_NAMESPACE, actionId);
            if (!prior)
                return undefined;
            return this.replayPreparedAction(tx, actor, prior, input.idempotencyKey, requestDigest);
        });
        if (replay)
            return replay;
        const initial = await this.options.repository.readSnapshot(actor.tenantId), initialCheck = this.validateRequest(initial, actor, input);
        this.policy(initial, actor, { policyId: input.policyId, responsibilityId: input.responsibilityId, capability: input.action, target: input.target, expiresAt: input.expiresAt, sources: initialCheck.sources });
        const provider = await this.options.resolveProvider(actor.tenantId, input.target.workspaceId, initialCheck.entry.provider);
        return this.bridge.store.transact(actor.tenantId, tx => {
            const snapshot = this.bridge.snapshot(tx), checked = this.validateRequest(snapshot, actor, input), policy = this.policy(snapshot, actor, { policyId: input.policyId, responsibilityId: input.responsibilityId, capability: input.action, target: input.target, expiresAt: input.expiresAt, sources: checked.sources });
            tx.beforeCommit!(() => { this.validateRequest(snapshot, actor, input); });
            if (provider.id !== checked.entry.provider || provider.binding.tenantId !== actor.tenantId || provider.binding.workspaceId !== input.target.workspaceId || provider.binding.streamVersion !== checked.binding.streamVersion)
                throw new EnterpriseError('PROVIDER_BINDING_CHANGED', 409);
            const prior = tx.getProjection<CoordinatedAction>(PROVIDER_ACTION_NAMESPACE, actionId);
            if (prior) {
                const scope = this.scope(tx, prior.executionId);
                this.readScope(tx, scope, actor);
                if (scope.requestDigest !== requestDigest)
                    throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
                return prior;
            }
            const workspaceId = input.target.workspaceId;
            const template: Scope['template'] = { salt: randomBytes(32).toString('hex'), owner: { tenantId: actor.tenantId, principalId: actor.principalId, sessionEpoch: actor.sessionEpoch }, permissionDigest: permissionDigest(snapshot, actor.principalId, workspaceId), responsibilityId: input.responsibilityId, settingsVersion: checked.configuration.settings!.streamVersion, provider: provider.id, providerVersion: provider.version, bindingVersion: checked.binding.streamVersion, capability: input.action, target: input.target, sources: checked.sources, expiresAt: input.expiresAt, goalId: input.goalId, amount: input.amount, goalBudget: input.goalBudget, inputDigest: input.inputDigest, ...(policy ? { policyId: policy.id, policyVersion: policy.streamVersion } : {}) };
            return this.requestPreparedAction(tx, input, template, requestDigest, policy);
        });
    }
    async prepareSalesFollowup(actor: EnterpriseActor, input: SalesActionAdmission): Promise<CoordinatedAction> {
        return this.prepareSalesAction(actor, input, 'followup');
    }
    async prepareSalesQuotePackage(actor: EnterpriseActor, input: SalesActionAdmission): Promise<CoordinatedAction> {
        return this.prepareSalesAction(actor, input, 'quote_version');
    }
    /** Admits only a preparation accepted through the signed Sales resource check. */
    private async prepareSalesAction(actor: EnterpriseActor, input: SalesActionAdmission, kind: 'followup' | 'quote_version'): Promise<CoordinatedAction> {
        const { workspaceId, connectionId, operationKey, responsibilityId, idempotencyKey } = input;
        if (![workspaceId, connectionId, operationKey, responsibilityId, idempotencyKey].every(value => typeof value === 'string' && value.trim() && value.length <= 200)) {
            throw new EnterpriseError('INVALID_BODY', 400);
        }
        if (!actor.sessionId) throw new EnterpriseError('FEDERATION_SESSION_REQUIRED', 401);
        return this.bridge.store.transact(actor.tenantId, tx => {
            const snapshot = this.bridge.snapshot(tx);
            const check = () => {
                this.actor(snapshot, actor);
                const identity = requireActor(reduceIdentityEvents(snapshot.records), actor, false, this.now());
                const accepted = readAcceptedSalesPreparation(tx, { tenantId: actor.tenantId, workspaceId, connectionId, operationKey });
                const objectType = accepted.target.objectType;
                if (kind === 'quote_version' ? objectType !== 'quote_version' : !['customer', 'opportunity'].includes(objectType)) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
                if (accepted.principalId !== actor.principalId || accepted.sessionEpoch !== actor.sessionEpoch
                    || accepted.identity.issuer !== identity.issuer || accepted.identity.subject !== identity.subject) throw new EnterpriseError('EXECUTION_PRINCIPAL_INVALID');
                if (Date.parse(accepted.prepared.expiresAt) <= Date.parse(this.now())) throw new EnterpriseError('EXECUTION_AUTHORITY_EXPIRED', 409);
                const configuration = executionConfiguration(snapshot.records, workspaceId), { binding, settings } = configuration;
                const entry = binding?.bindings.find(item => item.objectType === objectType);
                if (!binding || binding.mode !== 'sales' || binding.streamVersion !== accepted.providerBindingVersion || entry?.provider !== 'sales'
                    || !entry.supportedPorts.includes('prepareAction') || !entry.allowedActions.includes(accepted.action)) throw new EnterpriseError('PROVIDER_BINDING_CHANGED', 409);
                const role = settings?.responsibilities.find(item => item.id === responsibilityId);
                if (!settings || !role || !role.capabilities.includes(accepted.action) || !role.fieldClasses.includes('public')
                    || objectType === 'quote_version' && !role.fieldClasses.includes('price')) throw new EnterpriseError('RESPONSIBILITY_UNAVAILABLE', 409);
                this.salesTargetAccess(snapshot, actor, accepted, 'write');
                return { accepted, settingsVersion: settings.streamVersion };
            };
            const { accepted, settingsVersion } = check();
            tx.beforeCommit!(() => { if (check().accepted.digest !== accepted.digest) throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409); });
            const requestDigest = sha256([actor.principalId, accepted.digest, responsibilityId]);
            const prior = tx.getProjection<CoordinatedAction>(PROVIDER_ACTION_NAMESPACE, 'action:' + sha256([actor.tenantId, operationKey]));
            if (prior) return this.replayPreparedAction(tx, actor, prior, idempotencyKey, requestDigest);
            const operationDigest = sha256(operationKey), amount = { tokens: 0, costMinorUnits: '0', currency: 'CNY' } as const;
            const request: PreparedRequest = { idempotencyKey, operationKey, goalId: 'manual-work:' + operationDigest, nodeId: accepted.action,
                attemptId: 'manual-attempt:' + operationDigest, responsibilityId, target: accepted.target, action: accepted.action,
                preparedInputRef: accepted.prepared.preparedInputRef, inputDigest: accepted.prepared.inputDigest, expiresAt: accepted.prepared.expiresAt, amount, goalBudget: amount,
                ...(accepted.businessApprovalRef ? { businessApprovalRef: accepted.businessApprovalRef } : {}) };
            const template: Scope['template'] = { salt: randomBytes(32).toString('hex'), owner: { tenantId: actor.tenantId, principalId: actor.principalId, sessionEpoch: actor.sessionEpoch },
                permissionDigest: permissionDigest(snapshot, actor.principalId, workspaceId), settingsVersion, provider: 'sales', providerVersion: '1',
                bindingVersion: accepted.providerBindingVersion, capability: request.action, responsibilityId, target: accepted.target, sources: [],
                expiresAt: request.expiresAt, goalId: request.goalId, amount, goalBudget: amount, inputDigest: request.inputDigest,
                salesPreparation: { id: accepted.id, digest: accepted.digest, connectionId, operationKey, preparedInputRef: request.preparedInputRef,
                    ...(accepted.businessApprovalRef ? { businessApprovalRef: accepted.businessApprovalRef } : {}) } };
            return this.requestPreparedAction(tx, request, template, requestDigest);
        });
    }
    async get(actor: EnterpriseActor, id: string): Promise<CoordinatedAction> { return this.bridge.store.transact(actor.tenantId, tx => { const action = this.getAction(tx, actor.tenantId, id); const check = () => this.readScope(tx, this.scope(tx, action.executionId), actor); check(); tx.beforeCommit!(check); return action; }); }
    async previewSalesAction(actor: EnterpriseActor, id: string,
        verifyNativeRead: (target: ActionIntent['target'], connectionId: string) => Promise<void>): Promise<EnterpriseContractTypes['EnterpriseProviderActionPreview']> {
        const read = () => this.bridge.store.transact(actor.tenantId, tx => {
            const snapshot = this.bridge.snapshot(tx);
            const check = () => {
                const action = this.getAction(tx, actor.tenantId, id), scope = this.scope(tx, action.executionId), preparation = scope.template.salesPreparation;
                if (action.provider !== 'sales' || !preparation) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
                const binding = executionConfiguration(snapshot.records, scope.workspaceId).binding;
                if (binding?.mode !== 'sales' || binding.streamVersion !== scope.template.bindingVersion) throw new EnterpriseError('PROVIDER_BINDING_CHANGED', 409);
                const permission = scope.template.owner.principalId === actor.principalId ? 'read' : 'execution_approve';
                this.targetAccess(tx, snapshot, scope, actor, permission, false);
                const { connectionId, operationKey } = preparation;
                const preview = readAcceptedSalesPreparationPreview(tx, { tenantId: actor.tenantId, workspaceId: scope.workspaceId, connectionId, operationKey });
                if (preview.inputDigest !== action.inputDigest || canonicalJson(preview.request.target) !== canonicalJson(action.target)) {
                    throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
                }
                return { target: action.target, connectionId, preview, digest: sha256([scope.digest, action.actionDigest, preview]) };
            };
            const result = check();
            tx.beforeCommit!(() => { if (check().digest !== result.digest) throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409); });
            return result;
        });
        const original = await read();
        await verifyNativeRead(original.target, original.connectionId);
        const current = await read();
        if (current.digest !== original.digest) throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
        return current.preview;
    }
    resolveSalesQuotePackageInTransaction(tx: KernelTransaction, records: EnterpriseSnapshot['records'], actor: EnterpriseActor,
        workspaceId: string, connectionId: string, reference: string): SalesQuotePackageScope {
        const accepted = findSalesQuotePackage(tx, { tenantId: actor.tenantId, workspaceId, connectionId }, reference);
        const action = this.getAction(tx, actor.tenantId, 'action:' + sha256([actor.tenantId, accepted.operationKey]));
        const scope = this.scope(tx, action.executionId), document = accepted.prepared.document;
        if (!document || !('quoteMakerIdentity' in accepted.resource) || action.action !== 'issue_quote_package'
            || action.workspaceId !== workspaceId || action.provider !== 'sales' || action.inputDigest !== accepted.prepared.inputDigest
            || scope.template.salesPreparation?.digest !== accepted.digest || action.preparedInputRef !== accepted.prepared.preparedInputRef) {
            throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 409);
        }
        const snapshot = { tenantId: actor.tenantId, records, revision: 0, position: 0 };
        const official = action.status === 'settled' && action.receipt?.status === 'succeeded';
        this.targetAccess(tx, snapshot, scope, actor, official || scope.template.owner.principalId === actor.principalId ? 'read' : 'execution_approve', false);
        return { target: accepted.resource.reference, document, authorizationDigest: sha256([scope.digest, action.streamVersion, accepted.digest]),
            official };
    }
    private approvalView(tx: KernelTransaction, actor: EnterpriseActor, action: CoordinatedAction): EnterpriseContractTypes['EnterpriseExecutionApprovalView'] | undefined {
        if (!action.executionApprovalRef)
            return undefined;
        const approval = tx.getProjection<Approval>('approval', action.executionApprovalRef);
        if (!approval)
            return undefined;
        const scope = this.scope(tx, action.executionId), origin = tx.getProjection<ApprovalContext>(APPROVAL_CONTEXT, approval.id);
        let canDecide = false;
        if (approval.status === 'pending')
            try {
                const execution = tx.getProjection<Execution>('execution', action.executionId)!;
                this.admit(tx, { action: actionIntentView(action), execution, actorId: scope.template.owner.principalId, phase: 'prepare' });
                const snapshot = this.bridge.snapshot(tx);
                if (scope.template.salesPreparation) this.assertSalesExecutionConfigured(tx, snapshot, scope);
                const maker = this.targetAccess(tx, snapshot, scope, actor, 'execution_approve', true);
                canDecide = !(action.action === 'issue_quote_package' && (actor.principalId === scope.template.owner.principalId || actor.principalId === maker));
            }
            catch { }
        return { tenantId: action.tenantId, workspaceId: action.workspaceId, id: approval.id, streamVersion: approval.streamVersion, actionId: action.id, actionDigest: action.actionDigest, authorityRevisionId: action.authorityRevisionId, status: approval.status, initiatedByPrincipalId: scope.template.owner.principalId, ...(approval.decidedBy ? { approvedByPrincipalId: approval.decidedBy } : {}), origin: origin?.mode ?? 'manual', ...(origin?.policyId ? { policyId: origin.policyId, policyVersion: origin.policyVersion! } : {}), validUntil: approval.expiresAt, canDecide };
    }
    async listActions(actor: EnterpriseActor, workspaceId: string): Promise<EnterpriseContractTypes['EnterpriseActionList']> {
        return this.bridge.store.transact(actor.tenantId, tx => {
            const snapshot = this.bridge.snapshot(tx);
            const collect = () => {
                this.actor(snapshot, actor);
                const workspace = reduceIdentityEvents(snapshot.records).workspaces.get(workspaceId);
                if (!workspace || workspace.tenantId !== actor.tenantId) throw new EnterpriseError('WORKSPACE_NOT_FOUND', 404);
                const rows: EnterpriseContractTypes['EnterpriseActionList']['actions'][number][] = [];
                for (const action of tx.listProjections<CoordinatedAction>(PROVIDER_ACTION_NAMESPACE)) {
                    if (action.tenantId !== actor.tenantId || action.workspaceId !== workspaceId) continue;
                    const scope = this.scope(tx, action.executionId);
                    if (scope.workspaceId !== workspaceId || scope.tenantId !== actor.tenantId) throw new EnterpriseError('EXECUTION_SCOPE_INVALID', 503);
                    let approver = false;
                    try {
                        this.readScope(tx, scope, actor, snapshot);
                        this.targetAccess(tx, snapshot, scope, actor, 'execution_approve', false);
                        approver = true;
                    } catch (error) {
                        if (!(error instanceof EnterpriseError) || error.status !== 403) throw error;
                        if (actor.principalId !== scope.template.owner.principalId) continue;
                        try { this.readScope(tx, scope, actor, snapshot); }
                        catch (denied) { if (denied instanceof EnterpriseError && denied.status === 403) continue; throw denied; }
                    }
                    const status = action.status;
                    rows.push({ id: action.id, streamVersion: action.streamVersion, provider: action.provider, action: action.action,
                        expiresAt: action.expiresAt, status, cancelRequested: !!action.cancelRequestedAt,
                        canDecide: approver && status === 'awaiting_approval' && this.approvalView(tx, actor, action)?.canDecide === true,
                        canReconcile: approver && status === 'needs_reconciliation',
                        canCancel: !action.cancelRequestedAt && (status === 'awaiting_approval' || status === 'prepared' || status === 'committed') });
                }
                const priority = (row: typeof rows[number]) => row.canReconcile ? 0 : row.canDecide ? 1 : row.status === 'settled' ? 3 : 2;
                rows.sort((a, b) => priority(a) - priority(b) || Date.parse(a.expiresAt) - Date.parse(b.expiresAt) || a.id.localeCompare(b.id));
                return { actions: rows.slice(0, 100), hasMore: rows.length > 100 };
            };
            const result = collect();
            tx.beforeCommit!(() => { if (sha256(collect()) !== sha256(result)) throw new EnterpriseError('EXECUTION_ACCESS_CHANGED', 409); });
            return result;
        });
    }
    async view(actor: EnterpriseActor, id: string): Promise<EnterpriseContractTypes['EnterpriseActionView']> {
        return this.bridge.store.transact(actor.tenantId, tx => {
            const action = this.getAction(tx, actor.tenantId, id), scope = this.scope(tx, action.executionId);
            const check = () => this.readScope(tx, scope, actor);
            check();
            tx.beforeCommit!(check);
            const approval = this.approvalView(tx, actor, action), execution = tx.getProjection<Execution>('execution', action.executionId)!;
            return { action: actionIntentView(action), executionId: execution.id, executionStatus: execution.status, ...(approval ? { approval } : {}), ...(action.receipt ? { receipt: action.receipt } : {}), cancelRequested: !!action.cancelRequestedAt, ...(action.localOutcome ? { localOutcome: action.localOutcome } : {}) };
        });
    }
    async getApproval(actor: EnterpriseActor, id: string): Promise<EnterpriseContractTypes['EnterpriseExecutionApprovalView']> {
        return this.bridge.store.transact(actor.tenantId, tx => {
            const action = tx.listProjections<CoordinatedAction>(PROVIDER_ACTION_NAMESPACE).find(a => a.executionApprovalRef === id);
            if (!action)
                throw new EnterpriseError('APPROVAL_NOT_FOUND', 404);
            const scope = this.scope(tx, action.executionId), check = () => this.readScope(tx, scope, actor);
            check();
            tx.beforeCommit!(check);
            return this.approvalView(tx, actor, action)!;
        });
    }
    async decide(actor: EnterpriseActor, key: string, approvalId: string, expectedStreamVersion: number, actionDigest: string, decision: 'approve_once' | 'deny'): Promise<CoordinatedAction> {
        return this.bridge.store.transact(actor.tenantId, tx => {
            const approval = tx.getProjection<Approval>('approval', approvalId);
            if (!approval)
                throw new EnterpriseError('APPROVAL_NOT_FOUND', 404);
            const action = tx.listProjections<CoordinatedAction>(PROVIDER_ACTION_NAMESPACE).find(a => a.executionApprovalRef === approvalId);
            if (!action)
                throw new EnterpriseError('ACTION_NOT_FOUND', 404);
            const scope = this.scope(tx, action.executionId), snapshot = this.bridge.snapshot(tx);
            const check = () => {
                this.readScope(tx, scope, actor);
                if (action.actionDigest !== actionDigest) throw new EnterpriseError('ACTION_CHANGED', 409);
                const maker = this.targetAccess(tx, snapshot, scope, actor, 'execution_approve', false);
                if (action.action === 'issue_quote_package' && (actor.principalId === scope.template.owner.principalId || actor.principalId === maker)) {
                    throw new EnterpriseError('SEPARATION_OF_DUTIES_REQUIRED');
                }
            };
            check();
            if (scope.template.salesPreparation && decision === 'approve_once') this.assertSalesExecutionConfigured(tx, snapshot, scope);
            tx.beforeCommit!(check);
            const prior = tx.getIdempotency('enterprise.approval:' + actor.principalId, key), digest = sha256([approvalId, expectedStreamVersion, actionDigest, decision]);
            if (prior) {
                if (prior.requestDigest !== digest)
                    throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
                return action;
            }
            this.kernel.decideApprovalInTransaction(tx, actor.tenantId, actor.principalId, 'enterprise:' + key, approvalId, expectedStreamVersion, decision);
            if (decision === 'approve_once') {
                const record: ApprovalContext = { id: approvalId, actionId: action.id, actor: { tenantId: actor.tenantId, principalId: actor.principalId, sessionEpoch: actor.sessionEpoch }, permissionDigest: permissionDigest(snapshot, actor.principalId, scope.workspaceId), mode: 'manual', streamVersion: 1 };
                this.record(tx, APPROVAL_CONTEXT, approvalId, record, 'approval.enterprise_context_bound', actor.principalId);
                this.coordinator.enqueueInTransaction(tx, actor.tenantId, action.id);
            }
            else
                this.coordinator.cancelBeforeDispatchInTransaction(tx, actor.tenantId, action.id, actor.principalId);
            const result = this.getAction(tx, actor.tenantId, action.id);
            tx.putIdempotency({ tenantId: actor.tenantId, scope: 'enterprise.approval:' + actor.principalId, key, requestDigest: digest, response: { actionId: action.id }, createdAt: this.now() });
            return result;
        });
    }
    async cancel(actor: EnterpriseActor, key: string, id: string, expectedStreamVersion: number): Promise<CoordinatedAction> {
        return this.bridge.store.transact(actor.tenantId, tx => {
            const action = this.getAction(tx, actor.tenantId, id), scope = this.scope(tx, action.executionId), snapshot = this.bridge.snapshot(tx);
            const check = () => { this.actor(snapshot, actor); if (actor.principalId !== scope.template.owner.principalId) this.targetAccess(tx, snapshot, scope, actor, 'execution_approve', false); };
            check();
            tx.beforeCommit!(check);
            const prior = tx.getIdempotency('enterprise.cancel:' + actor.principalId, key), digest = sha256([id, expectedStreamVersion]);
            if (prior) {
                if (prior.requestDigest !== digest)
                    throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
                return action;
            }
            if (action.streamVersion !== expectedStreamVersion)
                throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
            const result = this.coordinator.requestCancellationInTransaction(tx, actor.tenantId, id, actor.principalId);
            appendKernelEvent(tx, { tenantId: actor.tenantId, aggregateType: 'execution.command', aggregateId: sha256([actor.principalId, 'cancel', key]), expectedStreamVersion: 0, type: 'execution.command_recorded', actorId: actor.principalId, generation: 0, correlationId: id, publicPayload: { actionId: id } });
            tx.putIdempotency({ tenantId: actor.tenantId, scope: 'enterprise.cancel:' + actor.principalId, key, requestDigest: digest, response: { actionId: id }, createdAt: this.now() });
            return result;
        });
    }
    async reconcile(actor: EnterpriseActor, key: string, id: string, expectedStreamVersion: number): Promise<CoordinatedAction> {
        const digest = sha256([id, expectedStreamVersion]);
        const pending = await this.bridge.store.transact(actor.tenantId, tx => {
            const action = this.getAction(tx, actor.tenantId, id), scope = this.scope(tx, action.executionId), snapshot = this.bridge.snapshot(tx);
            const check = () => { this.readScope(tx, scope, actor); this.targetAccess(tx, snapshot, scope, actor, 'execution_approve', false); };
            check();
            if (scope.template.salesPreparation) {
                this.assertSalesExecutionConfigured(tx, snapshot, scope);
            }
            tx.beforeCommit!(check);
            const prior = tx.getIdempotency('enterprise.reconcile:' + actor.principalId, key);
            if (prior && prior.requestDigest !== digest)
                throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
            return { action, replayed: !!prior };
        });
        if (pending.replayed)
            return pending.action;
        const action = pending.action, provider = await this.options.resolveProvider(actor.tenantId, action.workspaceId, action.provider);
        if (provider.id !== action.provider || provider.version !== action.toolVersion)
            throw new EnterpriseError('PROVIDER_BINDING_CHANGED', 409);
        const reply = await provider.getReceipt(action.operationKey, { tenantId: actor.tenantId, workspaceId: action.workspaceId, principalId: actor.principalId, principalSessionEpoch: actor.sessionEpoch, authorityRevisionId: action.authorityRevisionId, signal: new AbortController().signal });
        if (reply.status !== 'supported' || !['succeeded', 'not_executed'].includes(reply.value.status))
            throw new EnterpriseError('ACTION_RECEIPT_PENDING', 409);
        const usage = verifiedActionUsage(this.options.usageForReceipt, reply.value, action);
        return this.bridge.store.transact(actor.tenantId, tx => {
            const snapshot = this.bridge.snapshot(tx);
            this.actor(snapshot, actor);
            tx.beforeCommit!(() => this.actor(snapshot, actor));
            const result = this.coordinator.reconcileInTransaction(tx, actor.tenantId, id, expectedStreamVersion, actor.principalId, reply.value, usage);
            const prior = tx.getIdempotency('enterprise.reconcile:' + actor.principalId, key);
            if (prior) {
                if (prior.requestDigest !== digest)
                    throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
                return result;
            }
            appendKernelEvent(tx, { tenantId: actor.tenantId, aggregateType: 'execution.command', aggregateId: sha256([actor.principalId, 'reconcile', key]), expectedStreamVersion: 0, type: 'execution.command_recorded', actorId: actor.principalId, generation: 0, correlationId: id, publicPayload: { actionId: id } });
            tx.putIdempotency({ tenantId: actor.tenantId, scope: 'enterprise.reconcile:' + actor.principalId, key, requestDigest: digest, response: { actionId: id }, createdAt: this.now() });
            return result;
        });
    }
    createWorker(input: {
        id: string;
        jobs: WorkerStore;
        lock: WorkerLockState;
    }) { return new AgentOsWorker({ id: input.id, store: this.workerStore(input.jobs), lock: input.lock, now: () => new Date(this.now()), handlers: { 'provider.action.execute': this.workerHandler() } }); }
    workerStore(jobs: WorkerStore): WorkerStore & KernelStore { const methods = ['claimJob', 'renewJobLease', 'completeJob', 'failJob', 'interruptJob', 'markNeedsReconciliation'] as const; return { ...this.bridge.store, ...Object.fromEntries(methods.map(name => [name, (...args: unknown[]) => Reflect.apply(jobs[name], jobs, args)])) } as WorkerStore & KernelStore; }
    workerHandler(): WorkerJobHandler {
        return async (job, context) => {
            const abort = new AbortController();
            let checking = false, closed = false;
            const inspect = async () => {
                if (checking || closed)
                    return;
                checking = true;
                try {
                    await this.bridge.store.transact(job.tenantId, tx => {
                        const action = this.getAction(tx, job.tenantId, String(job.payload.actionId));
                        if (action.cancelRequestedAt)
                            throw new EnterpriseError('ACTION_CANCEL_REQUESTED');
                        const execution = tx.getProjection<Execution>('execution', action.executionId)!;
                        this.admit(tx, { action: actionIntentView(action), execution, actorId: execution.initiatedBy, phase: ['committed','needs_reconciliation'].includes(action.status) ? 'inflight' : 'dispatch' });
                    });
                }
                catch {
                    abort.abort();
                }
                finally {
                    checking = false;
                }
            };
            await inspect();
            const timer = setInterval(() => { void inspect(); }, 500);
            timer.unref?.();
            const handler = createProviderActionWorkerHandler({ store: this.bridge.store, coordinator: this.coordinator, now: this.now, resolveProvider: id => this.options.resolveProvider(job.tenantId, job.workspaceId!, id), usageForReceipt: this.options.usageForReceipt });
            try {
                return await handler(job, { ...context, signal: AbortSignal.any([context.signal, abort.signal]) });
            }
            finally {
                closed = true;
                clearInterval(timer);
            }
        };
    }
}
