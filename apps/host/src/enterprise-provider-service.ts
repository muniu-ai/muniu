// SPDX-License-Identifier: Apache-2.0
import { parseEnterpriseContract, type EnterpriseContractTypes, type ProviderBinding } from '@mn/contracts';
import type { BusinessProviderContext, BusinessProviderContribution } from '@mn/plugin-sdk';
import { sha256, type KernelStore } from '@mn/kernel';
import { BUSINESS_FIELD_CLASSES } from '@mn/plugin-business';
import { EnterpriseError, requireActor, reduceIdentityEvents, type EnterpriseActor } from '@mn/enterprise-services';
import type { ContentAddressedStorage, KeyProvider } from '@mn/storage';
import type { EnterpriseEventRepository } from './enterprise-event-repository.js';
import { EnterpriseBuiltinProvider } from './enterprise-builtin-provider.js';
import { EnterpriseExecutionRuntime } from './enterprise-execution-runtime.js';
import { EnterpriseExecutionConfigurationService, executionConfiguration } from './enterprise-execution-config.js';
import { salesReadableObjectTypes, type EnterpriseSalesReadClient } from './enterprise-sales-read-client.js';
import type { SalesActionEnabled, SalesProviderAction } from './enterprise-provider-request-registry.js';
const SALES_TYPES = new Set(['customer','contact','opportunity','followup_task','service_version','quote_version','contract','order','payment_schedule','receipt','refund','adjustment','expense']);
const SALES_FOLLOWUP_ACTIONS: readonly EnterpriseContractTypes['EnterpriseProviderActionPreparation']['action'][] = ['create_followup_task', 'update_followup_date'];
export interface EnterpriseActorProvider extends BusinessProviderContribution {
  readContent(reference: string, context: BusinessProviderContext): Promise<EnterpriseContractTypes['EnterpriseProviderContentView']>;
  readPrepared(reference: string, context: BusinessProviderContext): Promise<EnterpriseContractTypes['EnterpriseProviderActionPreview']>;
  readPackage(reference: string, context: BusinessProviderContext): Promise<EnterpriseContractTypes['EnterpriseProviderPackageContent']>;
  readReceiptEvidence(reference: string, context: BusinessProviderContext): Promise<EnterpriseContractTypes['EnterpriseProviderReceiptEvidence']>;
}
export class EnterpriseProviderService {
  readonly configuration: EnterpriseExecutionConfigurationService;
  constructor(readonly options: { store: KernelStore; repository: EnterpriseEventRepository; protection: { cas: ContentAddressedStorage; keyProvider: KeyProvider }; execution: EnterpriseExecutionRuntime; now?: () => string;
    salesClientFor?: (tenantId: string, workspaceId: string) => EnterpriseSalesReadClient | undefined; enableFollowupPreparation?: boolean; enableFollowupExecution?: boolean;
    enableQuotePreparation?: boolean; enableQuoteExecution?: boolean; salesActionEnabled?: SalesActionEnabled }) { this.configuration = new EnterpriseExecutionConfigurationService(options); }
  private now(): string { return this.options.now?.() ?? new Date().toISOString(); }
  private salesClient(tenantId: string, workspaceId: string): EnterpriseSalesReadClient | undefined {
    const client = this.options.salesClientFor?.(tenantId, workspaceId);
    client?.assertScope(tenantId, workspaceId);
    return client;
  }
  context(actor: EnterpriseActor, workspaceId: string): BusinessProviderContext { return { tenantId: actor.tenantId, workspaceId, principalId: actor.principalId, principalSessionEpoch: actor.sessionEpoch, signal: new AbortController().signal }; }
  private allowsSalesAction(scope: Pick<ProviderBinding, 'tenantId' | 'workspaceId'>, action: SalesProviderAction, execution = false): boolean {
    const configured = this.options.salesActionEnabled?.(scope.tenantId, scope.workspaceId, action);
    if (configured !== undefined) return configured;
    return (action === 'issue_quote_package'
      ? execution ? this.options.enableQuoteExecution : this.options.enableQuotePreparation
      : execution ? this.options.enableFollowupExecution : this.options.enableFollowupPreparation) === true;
  }
  async initialize(actor: EnterpriseActor, workspaceId: string, expected: number, key: string): Promise<ProviderBinding> {
    const identity = reduceIdentityEvents(await this.options.repository.read(actor.tenantId)), member = requireActor(identity, actor, true, this.now()), workspace = identity.workspaces.get(workspaceId);
    if (!member.organizationAdmin) throw new EnterpriseError('ORGANIZATION_ADMIN_REQUIRED');
    if (!workspace) throw new EnterpriseError('WORKSPACE_NOT_FOUND', 404);
    const sales = workspace.mode === 'sales' ? this.salesClient(actor.tenantId, workspaceId) : undefined;
    const scope = { tenantId: actor.tenantId, workspaceId };
    const binding: ProviderBinding = { id: workspaceId, tenantId: actor.tenantId, workspaceId, streamVersion: expected + 1, mode: workspace.mode, bindings: Object.keys(BUSINESS_FIELD_CLASSES).map(objectType => {
      const type = objectType as ProviderBinding['bindings'][number]['objectType'], available = workspace.mode === 'builtin';
      const implemented: readonly SalesProviderAction[] = type === 'quote_version' ? ['issue_quote_package']
        : type === 'customer' || type === 'opportunity' ? SALES_FOLLOWUP_ACTIONS : [];
      const allowedActions = available ? implemented : sales ? implemented.filter(action => this.allowsSalesAction(scope, action)) : [];
      const supportedPorts: ProviderBinding['bindings'][number]['supportedPorts'][number][] = [];
      if (available || sales && salesReadableObjectTypes.has(type)) supportedPorts.push('readSnapshot', 'listChanges');
      if (allowedActions.length) {
        supportedPorts.push('prepareAction');
        if (available || allowedActions.every(action => this.allowsSalesAction(scope, action, true))) supportedPorts.push('executeAction', 'getReceipt');
      }
      return { objectType: type, provider: workspace.mode === 'sales' && SALES_TYPES.has(type) ? 'sales' : 'builtin', allowedActions, supportedPorts };
    }) };
    return this.configuration.registerBinding(actor, workspaceId, key, expected, binding);
  }
  async forActor(actor: EnterpriseActor, workspaceId: string): Promise<EnterpriseActorProvider> {
    const originalActor = structuredClone(actor), config = await this.configuration.get(originalActor, workspaceId);
    if (!config.binding) throw new EnterpriseError('PROVIDER_BINDING_REQUIRED', 409);
    if (config.binding.mode === 'sales') return this.sales(originalActor, config.binding);
    return this.builtin(config.binding, async context => {
      if (context.principalId !== originalActor.principalId || context.tenantId !== originalActor.tenantId) throw new EnterpriseError('PROVIDER_CONTEXT_MISMATCH');
      return originalActor;
    });
  }
  private salesFollowupPreparation(entry: ProviderBinding['bindings'][number], binding: ProviderBinding): boolean {
    return entry.provider === 'sales' && (entry.objectType === 'customer' || entry.objectType === 'opportunity')
      && entry.supportedPorts.includes('prepareAction') && entry.allowedActions.length > 0
      && entry.allowedActions.every(action => SALES_FOLLOWUP_ACTIONS.includes(action) && this.allowsSalesAction(binding, action));
  }
  private salesFollowupExecution(entry: ProviderBinding['bindings'][number], binding: ProviderBinding): boolean {
    return this.salesFollowupPreparation(entry, binding) && entry.allowedActions.every(action => this.allowsSalesAction(binding, action, true))
      && entry.supportedPorts.includes('executeAction') && entry.supportedPorts.includes('getReceipt');
  }
  private salesQuotePreparation(entry: ProviderBinding['bindings'][number], binding: ProviderBinding): boolean {
    return this.allowsSalesAction(binding, 'issue_quote_package') && entry.provider === 'sales' && entry.objectType === 'quote_version'
      && entry.supportedPorts.includes('prepareAction') && entry.allowedActions.length === 1 && entry.allowedActions[0] === 'issue_quote_package';
  }
  private salesQuoteExecution(entry: ProviderBinding['bindings'][number], binding: ProviderBinding): boolean {
    return this.allowsSalesAction(binding, 'issue_quote_package', true) && this.salesQuotePreparation(entry, binding)
      && entry.supportedPorts.includes('executeAction') && entry.supportedPorts.includes('getReceipt');
  }
  private sales(actor: EnterpriseActor, binding: ProviderBinding): EnterpriseActorProvider {
    if (!actor.sessionId) throw new EnterpriseError('FEDERATION_SESSION_REQUIRED', 401);
    if (!this.salesClient(actor.tenantId, binding.workspaceId)) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    const customer = binding.bindings.find(entry => entry.objectType === 'customer');
    if (!customer || customer.provider !== 'sales' || !['readSnapshot', 'listChanges'].every(port => customer.supportedPorts.includes(port as 'readSnapshot' | 'listChanges'))
      || binding.bindings.some(entry => {
        const prepares = this.salesFollowupPreparation(entry, binding) || this.salesQuotePreparation(entry, binding);
        const executes = this.salesFollowupExecution(entry, binding) || this.salesQuoteExecution(entry, binding);
        return (entry.allowedActions.length > 0 && !prepares) || entry.supportedPorts.some(port => entry.provider !== 'sales'
          || !salesReadableObjectTypes.has(entry.objectType) || (!['readSnapshot', 'listChanges'].includes(port) && !(port === 'prepareAction' && prepares)
            && !(['executeAction', 'getReceipt'].includes(port) && executes)));
      })) {
      throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    }
    const tenantId = actor.tenantId, workspaceId = binding.workspaceId, bindingDigest = sha256(binding);
    const current = async (context: BusinessProviderContext): Promise<EnterpriseSalesReadClient> => {
      if (context.tenantId !== tenantId || context.workspaceId !== workspaceId || context.principalId !== actor.principalId || context.principalSessionEpoch !== actor.sessionEpoch) {
        throw new EnterpriseError('PROVIDER_CONTEXT_MISMATCH');
      }
      if (context.signal.aborted) throw new EnterpriseError('PROVIDER_CANCELLED', 409);
      const config = await this.configuration.get(actor, workspaceId);
      if (!config.binding || sha256(config.binding) !== bindingDigest) throw new EnterpriseError('PROVIDER_BINDING_CHANGED', 409);
      const client = this.salesClient(tenantId, workspaceId);
      if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
      return client;
    };
    const unavailable = async (_reference: string, context: BusinessProviderContext): Promise<never> => {
      await current(context); throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    };
    const assertBoundReference = (reference: EnterpriseContractTypes['EnterpriseProviderObjectReference'], port: 'readSnapshot' | 'listChanges') => {
      if (!('provider' in reference) || reference.provider !== 'sales' || reference.tenantId !== tenantId || reference.workspaceId !== workspaceId
        || !binding.bindings.some(entry => entry.objectType === reference.objectType && entry.provider === reference.provider && entry.supportedPorts.includes(port))) {
        throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
      }
    };
    return {
      id: 'sales', version: '1', binding: structuredClone(binding),
      readSnapshot: async (reference, context) => {
        const client = await current(context);
        assertBoundReference(reference, 'readSnapshot');
        return { status: 'supported', value: await client.readSnapshot(actor, reference, context.signal) };
      },
      listChanges: async (cursor, context) => {
        const value = await (await current(context)).listChanges(actor, cursor, context.signal);
        for (const change of value.changes) assertBoundReference(change.snapshot.objectRef, 'listChanges');
        return { status: 'supported', value };
      },
      readContent: async (reference, context) => {
        const value = await (await current(context)).readContent(actor, reference, context.signal);
        assertBoundReference(value.reference, 'readSnapshot');
        return value;
      },
      prepareAction: async (request, context) => {
        const client = await current(context);
        const key = 'sales-prepare:' + sha256([actor.tenantId, workspaceId, actor.principalId, request.operationKey]);
        if (request.action === 'issue_quote_package') {
          const quote = binding.bindings.find(item => item.objectType === request.target.objectType);
          if (quote && this.salesQuotePreparation(quote, binding)) return { status: 'supported', value: await client.prepareQuotePackage(actor, request, key, context.signal) };
        } else {
          const entry = binding.bindings.find(item => item.objectType === request.target.objectType);
          if (entry && this.salesFollowupPreparation(entry, binding) && entry.allowedActions.includes(request.action))
            return { status: 'supported', value: await client.prepareFollowup(actor, request, key, context.signal) };
        }
        return { status: 'not_supported', capability: 'prepareAction' };
      },
      executeAction: async (_intent, context) => { await current(context); return { status: 'not_supported', capability: 'executeAction' }; },
      getReceipt: async (_operationKey, context) => { await current(context); return { status: 'not_supported', capability: 'getReceipt' }; },
      readPrepared: unavailable,
      readPackage: async (reference, context) => {
        const client = await current(context);
        if (!binding.bindings.some(entry => this.salesQuotePreparation(entry, binding))) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
        return client.readQuotePackage(actor, reference, context.signal);
      },
      readReceiptEvidence: unavailable,
    };
  }
  private builtin(binding: ProviderBinding, actorFor: (context: BusinessProviderContext) => Promise<EnterpriseActor>): EnterpriseBuiltinProvider {
    return new EnterpriseBuiltinProvider({ ...this.options, binding, actorFor, assertExecution: (tx, records, intent, context) => this.options.execution.assertProviderExecution(tx, records, intent, context) });
  }
  async readCurrentSalesOrder(actor: EnterpriseActor, workspaceId: string, reference: EnterpriseContractTypes['EnterpriseProviderCurrentOrderQuery']['reference']): Promise<EnterpriseContractTypes['EnterpriseSalesOrderDeliveryScope']> {
    const provider = await this.forActor(actor, workspaceId);
    if (provider.binding.mode !== 'sales' || reference.tenantId !== actor.tenantId || reference.workspaceId !== workspaceId
      || !provider.binding.bindings.some(entry => entry.objectType === 'order' && entry.provider === 'sales' && entry.supportedPorts.includes('readSnapshot'))) {
      throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    }
    const client = this.salesClient(actor.tenantId, workspaceId);
    if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    return client.readCurrentOrder(actor, reference);
  }
  async readCurrentSalesFinancial(actor: EnterpriseActor, workspaceId: string,
    reference: EnterpriseContractTypes['EnterpriseProviderCurrentFinancialQuery']['reference']): Promise<EnterpriseContractTypes['EnterpriseProviderContentView']> {
    const provider = await this.forActor(actor, workspaceId);
    if (provider.binding.mode !== 'sales' || reference.tenantId !== actor.tenantId || reference.workspaceId !== workspaceId
      || !provider.binding.bindings.some(entry => entry.objectType === reference.objectType && entry.provider === 'sales' && entry.supportedPorts.includes('readSnapshot'))) {
      throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    }
    const client = this.salesClient(actor.tenantId, workspaceId);
    if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    return client.readCurrentFinancial(actor, reference);
  }
  async issueExpenseProjectGrant(actor: EnterpriseActor, workspaceId: string, input: EnterpriseContractTypes['EnterpriseExpenseProjectCheck']) {
    const client = this.salesClient(actor.tenantId, workspaceId);
    if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    return client.issueExpenseProjectGrant(actor, input);
  }
  async issueOrderCancellationGrant(actor: EnterpriseActor, workspaceId: string, input: EnterpriseContractTypes['EnterpriseSalesOrderCancellationCheck']) {
    const client = this.salesClient(actor.tenantId, workspaceId);
    if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    return client.issueOrderCancellationGrant(actor, input);
  }
  async issueOrderAdditionGrant(actor: EnterpriseActor, workspaceId: string, input: EnterpriseContractTypes['EnterpriseSalesOrderAdditionCheck']) {
    const client = this.salesClient(actor.tenantId, workspaceId);
    if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    return client.issueOrderAdditionGrant(actor, input);
  }
  async readSalesProjectExpensePreview(actor: EnterpriseActor, workspaceId: string,
    input: EnterpriseContractTypes['EnterpriseSalesProjectExpenseQuery']): Promise<EnterpriseContractTypes['EnterpriseSalesProjectExpensePreview']> {
    const client = this.salesClient(actor.tenantId, workspaceId);
    if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    const snapshot = await client.readProjectExpenses(actor, input);
    const { tenantId, workspaceId: projectWorkspace, objectType, objectId } = snapshot.projectReference;
    // Recording the report advances the project stream without changing the Sales facts reviewed.
    const digest = sha256({ ...snapshot, projectReference: { tenantId, workspaceId: projectWorkspace, objectType, objectId },
      expenses: snapshot.expenses.slice().sort((left, right) => left.reference.objectId.localeCompare(right.reference.objectId, 'en')) });
    return { snapshot, digest };
  }
  async readSalesOrderBalance(actor: EnterpriseActor, workspaceId: string,
    input: EnterpriseContractTypes['EnterpriseSalesOrderBalanceQuery']): Promise<EnterpriseContractTypes['EnterpriseSalesOrderBalance']> {
    const client = this.salesClient(actor.tenantId, workspaceId);
    if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    return client.readOrderBalance(actor, input);
  }
  async resolveRuntime(tenantId: string, workspaceId: string, providerId: string): Promise<BusinessProviderContribution> {
    const binding = executionConfiguration(await this.options.repository.read(tenantId), workspaceId).binding;
    if (!binding) throw new EnterpriseError('PROVIDER_BINDING_REQUIRED', 409);
    if (providerId === 'sales' && binding.mode === 'sales' && (this.options.enableFollowupExecution === true || this.options.enableQuoteExecution === true
      || binding.bindings.some(entry => entry.allowedActions.some(action => this.allowsSalesAction(binding, action, true))))) return this.salesExecutionRuntime(binding);
    if (providerId !== 'builtin' || binding.mode !== 'builtin') throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    return this.builtin(binding, context => this.options.execution.providerActor(context));
  }
  private salesExecutionRuntime(binding: ProviderBinding): BusinessProviderContribution {
    const executable = binding.bindings.filter(entry => this.salesFollowupExecution(entry, binding) || this.salesQuoteExecution(entry, binding));
    if (!executable.length) throw new EnterpriseError('SALES_EXECUTION_UNCONFIGURED', 503);
    if (!this.salesClient(binding.tenantId, binding.workspaceId)) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    const current = (context: BusinessProviderContext) => {
      if (context.tenantId !== binding.tenantId || context.workspaceId !== binding.workspaceId) throw new EnterpriseError('PROVIDER_CONTEXT_MISMATCH');
      if (context.signal.aborted) throw new EnterpriseError('PROVIDER_CANCELLED', 409);
      const client = this.salesClient(binding.tenantId, binding.workspaceId);
      if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
      return client;
    };
    return {
      id: 'sales', version: '1', binding: structuredClone(binding),
      readSnapshot: async () => ({ status: 'not_supported', capability: 'readSnapshot' }),
      listChanges: async () => ({ status: 'not_supported', capability: 'listChanges' }),
      prepareAction: async () => ({ status: 'not_supported', capability: 'prepareAction' }),
      executeAction: async (intent, context) => {
        const client = current(context);
        if (!context.executionLease || context.authorityRevisionId !== intent.authorityRevisionId) throw new EnterpriseError('ACTION_LEASE_REQUIRED', 409);
        if (!executable.some(entry => entry.objectType === intent.target.objectType && entry.allowedActions.includes(intent.action))) {
          throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
        }
        return { status: 'supported', value: await client.executeLeasedAction(intent, context.executionLease, context.signal) };
      },
      getReceipt: async (operationKey, context) => {
        const client = current(context), { tenantId, workspaceId, principalId, principalSessionEpoch, authorityRevisionId } = context;
        if (!authorityRevisionId || principalSessionEpoch === undefined) throw new EnterpriseError('FEDERATION_RECEIPT_AUTHORITY_REQUIRED', 403);
        const scope = { tenantId, workspaceId, principalId, sessionEpoch: principalSessionEpoch, authorityRevisionId };
        return { status: 'supported', value: await client.readFollowupReceipt(scope, operationKey, context.signal) };
      },
    };
  }
  async createAction(actor: EnterpriseActor, workspaceId: string, key: string, raw: EnterpriseContractTypes['EnterpriseProviderActionCreate']): Promise<EnterpriseContractTypes['EnterpriseActionView']> {
    if (!key.trim() || key.length > 200) throw new EnterpriseError('IDEMPOTENCY_KEY_REQUIRED', 400);
    const input = parseEnterpriseContract('EnterpriseProviderActionCreate', raw);
    const operationKey = 'manual-operation:' + sha256([actor.tenantId, workspaceId, actor.principalId, key]);
    if ('provider' in input.target) return this.createSalesAction(actor, workspaceId, key, operationKey, input);
    const provider = await this.forActor(actor, workspaceId);
    const configuration = await this.configuration.get(actor, workspaceId);
    if (!configuration.settings?.responsibilities.some(r => r.id === input.responsibilityId && r.capabilities.includes(input.action))) throw new EnterpriseError('RESPONSIBILITY_UNAVAILABLE', 409);
    const { responsibilityId, policyId, ...actionInput } = input;
    let previous: Awaited<ReturnType<EnterpriseExecutionRuntime['get']>> | undefined;
    try { previous = await this.options.execution.get(actor, 'action:' + sha256([actor.tenantId, operationKey])); }
    catch (error) { if (!(error instanceof EnterpriseError) || error.code !== 'ACTION_NOT_FOUND') throw error; }
    const request = parseEnterpriseContract('EnterpriseProviderActionPreparation', { ...actionInput, tenantId: actor.tenantId, workspaceId, operationKey, providerBindingVersion: previous?.providerBindingVersion ?? provider.binding.streamVersion });
    let prepared: EnterpriseContractTypes['EnterpriseProviderPreparedAction'];
    if (previous) {
      const preview = await provider.readPrepared(previous.preparedInputRef, this.context(actor, workspaceId));
      if (sha256(preview.request) !== sha256(request)) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
      prepared = { preparedInputRef: previous.preparedInputRef, inputDigest: previous.inputDigest, target: previous.target, expiresAt: previous.expiresAt };
    } else {
      const result = await provider.prepareAction(request, this.context(actor, workspaceId));
      if (result.status !== 'supported') throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
      prepared = result.value;
    }
    const action = await this.options.execution.prepare(actor, { ...prepared, target: input.target, idempotencyKey: key, operationKey, goalId: 'manual-work:' + sha256(operationKey), nodeId: input.action, attemptId: 'manual-attempt:' + sha256(operationKey), responsibilityId, action: input.action, amount: { tokens: 0, costMinorUnits: '0', currency: 'CNY' }, goalBudget: { tokens: 0, costMinorUnits: '0', currency: 'CNY' }, ...('businessApprovalRef' in input ? { businessApprovalRef: input.businessApprovalRef } : {}), ...(policyId ? { policyId } : {}) });
    return this.options.execution.view(actor, action.id);
  }
  private async createSalesAction(actor: EnterpriseActor, workspaceId: string, key: string, operationKey: string,
    input: EnterpriseContractTypes['EnterpriseProviderActionCreate']): Promise<EnterpriseContractTypes['EnterpriseActionView']> {
    const quote = input.action === 'issue_quote_package', expected = quote ? ['quote_version'] : ['customer', 'opportunity'];
    if (!this.allowsSalesAction({ tenantId: actor.tenantId, workspaceId }, input.action) || !('provider' in input.target)
      || input.target.provider !== 'sales' || !expected.includes(input.target.objectType)) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    if (input.policyId !== undefined) throw new EnterpriseError('POLICY_ACTION_NOT_ALLOWED', 409);
    if (input.target.tenantId !== actor.tenantId || input.target.workspaceId !== workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    if (Date.parse(input.expiresAt) <= Date.parse(this.now())) throw new EnterpriseError('ACTION_EXPIRED', 409);
    const { binding, settings } = await this.configuration.get(actor, workspaceId);
    if (binding?.mode !== 'sales') throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
    if (!settings?.responsibilities.some(role => role.id === input.responsibilityId && role.capabilities.includes(input.action)
      && role.fieldClasses.includes('public') && (!quote || role.fieldClasses.includes('price')))) {
      throw new EnterpriseError('RESPONSIBILITY_UNAVAILABLE', 409);
    }
    const client = this.salesClient(actor.tenantId, workspaceId);
    if (!client) throw new EnterpriseError('PROVIDER_CONNECTION_UNCONFIGURED', 503);
    const { responsibilityId, policyId: _policy, ...actionInput } = input;
    const request = parseEnterpriseContract('EnterpriseProviderActionPreparation', { ...actionInput, tenantId: actor.tenantId, workspaceId,
      operationKey, providerBindingVersion: binding.streamVersion });
    const prepared = await this.sales(actor, binding).prepareAction(request, this.context(actor, workspaceId));
    if (prepared.status !== 'supported') throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    const admission = { workspaceId, connectionId: client.connectionId, operationKey, responsibilityId, idempotencyKey: key };
    const action = quote ? await this.options.execution.prepareSalesQuotePackage(actor, admission) : await this.options.execution.prepareSalesFollowup(actor, admission);
    return this.options.execution.view(actor, action.id);
  }
  async previewAction(actor: EnterpriseActor, id: string): Promise<EnterpriseContractTypes['EnterpriseProviderActionPreview']> {
    const action = await this.options.execution.get(actor, id), provider = await this.forActor(actor, action.workspaceId);
    if ('provider' in action.target && action.target.provider === 'sales') {
      const entry = provider.binding.bindings.find(item => item.objectType === action.target.objectType);
      if (!entry || !(this.salesFollowupPreparation(entry, provider.binding) || this.salesQuotePreparation(entry, provider.binding))) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
      return this.options.execution.previewSalesAction(actor, id, async (target, connectionId) => {
        const client = this.salesClient(actor.tenantId, action.workspaceId);
        if (!client || client.connectionId !== connectionId) throw new EnterpriseError('FEDERATION_CONTEXT_CHANGED', 409);
        await client.readSnapshot(actor, target);
      });
    }
    return provider.readPrepared(action.preparedInputRef, this.context(actor, action.workspaceId));
  }
}
