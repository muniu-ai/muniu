// SPDX-License-Identifier: Apache-2.0
import { randomUUID, type KeyObject } from 'node:crypto';
import { ENTERPRISE_PROVIDER_OPERATION_SCHEMAS, parseEnterpriseContract, sameEnterpriseObject, type EnterpriseContractTypes, type ExternalObjectRef, type JsonObject } from '@mn/contracts';
import { appendKernelEvent, sha256, type ExternalReadBoundary, type KernelStore, type KernelTransaction } from '@mn/kernel';
import { EnterpriseError, reduceAccessEvents, reduceIdentityEvents, requireActor, resolveObjectAccess, type EnterpriseActor, type EnterpriseRecord, type FieldClass, type ObjectAccessDescriptor } from '@mn/enterprise-services';
import type { EnterpriseEventRepository } from './enterprise-event-repository.js';
import { EnterpriseKernelBridge } from './enterprise-kernel-bridge.js';
import { executionBusinessObject, executionConfiguration, executionObjectAccess, executionPermissionDigest } from './enterprise-execution-config.js';
import { businessAccessDescriptor, businessObjectAtVersion, enterpriseBusinessFacts } from './enterprise-business.js';
import { signProviderAssertion, verifyProviderAssertion } from './enterprise-provider-token.js';

export const PROVIDER_REQUEST_NAMESPACE = 'federation.provider_request';
const preparationResourceNamespace = 'federation.provider_preparation_resource';
const acceptedPreparationNamespace = 'federation.accepted_preparation';
const quotePackageNamespace = 'federation.quote_package_reference';
type Operation = EnterpriseContractTypes['EnterpriseProviderDelegation']['operation'];
export type SalesProviderAction = EnterpriseContractTypes['EnterpriseProviderActionPreparation']['action'];
export type SalesActionEnabled = (tenantId: string, workspaceId: string, action: SalesProviderAction) => boolean;
export interface ProviderPeer {
  readonly id: string; readonly tenantId: string; readonly workspaceId: string; readonly version: number; readonly enabled: boolean;
  readonly endpoint?: string;
  readonly allowedActions?: readonly SalesProviderAction[];
  readonly issuer: string; readonly audience: string; readonly keyId: string;
  readonly verificationKeys: ReadonlyMap<string, KeyObject>; readonly signingKey: () => Promise<KeyObject>;
  readonly serviceIdentity?: { readonly issuer: string; readonly audience: string; readonly subject: string; readonly verificationKeys: ReadonlyMap<string, KeyObject> };
  readonly departmentMappings?: ReadonlyMap<string, string>;
}
export interface ProviderRequest {
  readonly workspaceId: string; readonly connectionId: string; readonly operation: Operation; readonly body: unknown; readonly idempotencyKey?: string;
}
type LeasedReadBoundary = Omit<ExternalReadBoundary, 'occurredAt'>;
export interface SalesExecutionLease {
  readonly jobId: string; readonly workerId: string; readonly fencingToken: number;
}
export interface LeasedSalesExecution {
  readonly actor: EnterpriseActor;
  readonly workspaceId: string;
  readonly connectionId: string;
  readonly expiresAt: string;
  readonly approval?: EnterpriseContractTypes['EnterpriseSalesExecutionApproval'];
}
export interface SalesFollowupReceiptScope {
  readonly tenantId: string; readonly workspaceId: string; readonly principalId: string;
  readonly sessionEpoch: number; readonly authorityRevisionId: string;
}
export interface SalesFollowupReceiptRead {
  readonly actor: EnterpriseActor;
  readonly workspaceId: string;
  readonly connectionId: string;
  readonly target: SalesReceiptTarget;
}
type ReadScope = readonly EnterpriseContractTypes['EnterpriseProviderReadObjectScope'][];
interface LeasedSalesRead {
  readonly actor: EnterpriseActor;
  readonly workspaceId: string;
  readonly sourceId: string;
  readonly expiresAt: string;
  readonly authorizationDigest: string;
  readonly requestDigest: string;
  readonly readScope: ReadScope;
}
interface StoredRequest {
  readonly id: string; readonly streamVersion: number; readonly tenantId: string; readonly actor: EnterpriseActor;
  readonly request: ProviderRequest; readonly permissionDigest: string; readonly connectionDigest: string;
  readonly claims: EnterpriseContractTypes['EnterpriseProviderDelegation'];
  readonly lease?: LeasedReadBoundary;
  readonly salesExecutionLease?: SalesExecutionLease;
  readonly salesExecutionApproval?: EnterpriseContractTypes['EnterpriseSalesExecutionApproval'];
  readonly salesFollowupReceiptScope?: SalesFollowupReceiptScope;
  readonly salesFollowupReceiptTarget?: SalesReceiptTarget;
}
interface PreparationResource {
  readonly id: string;
  readonly tenantId: string;
  readonly streamVersion: 1;
  readonly authorizationRevision: string;
  readonly requestDigest: string;
  readonly resource: EnterpriseContractTypes['EnterpriseProviderResourceDescriptor'];
  readonly access: EnterpriseContractTypes['EnterpriseProviderResourceAccess'];
}
type PreparedAction = EnterpriseContractTypes['EnterpriseProviderPreparedAction'];
type SalesReceiptTarget = ExternalObjectRef & {
  readonly provider: 'sales';
  readonly objectType: NonNullable<EnterpriseContractTypes['EnterpriseProviderRequestStatus']['receiptObjectType']>;
};
export interface AcceptedSalesPreparation {
  readonly id: string;
  readonly digest: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly connectionId: string;
  readonly operationKey: string;
  readonly principalId: string;
  readonly sessionEpoch: number;
  readonly identity: EnterpriseContractTypes['EnterpriseProviderDelegation']['identity'];
  readonly action: EnterpriseContractTypes['EnterpriseProviderActionPreparation']['action'];
  readonly businessApprovalRef?: string;
  readonly providerBindingVersion: number;
  readonly idempotencyKey: string;
  readonly prepared: Omit<PreparedAction, 'target'> & { readonly target: ExternalObjectRef };
  readonly target: ExternalObjectRef;
  readonly resource: EnterpriseContractTypes['EnterpriseProviderResourceDescriptor'];
  readonly access: EnterpriseContractTypes['EnterpriseProviderResourceAccess'];
}
function preparationFactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
  }
  return value as Record<string, unknown>;
}
function preparationFact<K extends keyof EnterpriseContractTypes>(schema: K, value: unknown): EnterpriseContractTypes[K] {
  try { return parseEnterpriseContract(schema, value); }
  catch { throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409); }
}

interface AcceptedSalesPreparationKey {
  readonly tenantId: string; readonly workspaceId: string; readonly connectionId: string; readonly operationKey: string;
}
export interface SalesQuotePackageScope {
  readonly target: EnterpriseContractTypes['EnterpriseProviderQuoteResourceDescriptor']['reference'];
  readonly document: EnterpriseContractTypes['EnterpriseProviderQuoteFile'];
  readonly authorizationDigest: string;
  readonly official: boolean;
}
const quoteReferenceId = (tenantId: string, workspaceId: string, connectionId: string, reference: string) => sha256([tenantId, workspaceId, connectionId, reference]);

export function findSalesQuotePackage(tx: KernelTransaction, key: Omit<AcceptedSalesPreparationKey, 'operationKey'>, reference: string): AcceptedSalesPreparation {
  const pointer = tx.getProjection<{ operationKey: string; digest: string }>(quotePackageNamespace, quoteReferenceId(key.tenantId, key.workspaceId, key.connectionId, reference));
  if (!pointer) throw new EnterpriseError('PROVIDER_CONTENT_NOT_FOUND', 404);
  const accepted = readAcceptedSalesPreparation(tx, { ...key, operationKey: pointer.operationKey });
  if (accepted.digest !== pointer.digest || accepted.action !== 'issue_quote_package' || accepted.prepared.document?.protectedContentRef !== reference) {
    throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
  }
  return accepted;
}
function readAcceptedSalesPreparationFacts(tx: KernelTransaction, key: AcceptedSalesPreparationKey): {
  readonly accepted: AcceptedSalesPreparation;
  readonly request: EnterpriseContractTypes['EnterpriseProviderActionPreparation'];
} {
  const id = sha256([key.tenantId, key.workspaceId, key.connectionId, key.operationKey]);
  const raw = tx.getProjection<unknown>(acceptedPreparationNamespace, id);
  if (raw === undefined) throw new EnterpriseError('FEDERATION_PREPARATION_RESOURCE_REQUIRED', 409);
  const accepted = preparationFactObject(raw, ['tenantId', 'workspaceId', 'connectionId', 'operationKey', 'principalId', 'sessionEpoch',
    'requestDigest', 'authorizationRevision', 'resource', 'access', 'prepared', 'id', 'digest', 'streamVersion', 'grantId']);
  if (accepted.id !== id || accepted.streamVersion !== 1 || accepted.tenantId !== key.tenantId || accepted.workspaceId !== key.workspaceId
    || accepted.connectionId !== key.connectionId || accepted.operationKey !== key.operationKey || typeof accepted.grantId !== 'string') {
    throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
  }
  const rawRequest = tx.getProjection<unknown>(PROVIDER_REQUEST_NAMESPACE, accepted.grantId);
  const rawChecked = tx.getProjection<unknown>(preparationResourceNamespace, accepted.grantId);
  if (rawRequest === undefined || rawChecked === undefined) throw new EnterpriseError('FEDERATION_PREPARATION_RESOURCE_REQUIRED', 409);
  const saved = preparationFactObject(rawRequest, ['id', 'streamVersion', 'tenantId', 'actor', 'request', 'permissionDigest', 'connectionDigest', 'claims']);
  const actor = preparationFactObject(saved.actor, ['tenantId', 'principalId', 'sessionEpoch', 'sessionId']);
  const checked = preparationFactObject(rawChecked, ['id', 'tenantId', 'streamVersion', 'authorizationRevision', 'requestDigest', 'resource', 'access']);
  const claims = preparationFact('EnterpriseProviderDelegation', saved.claims);
  const request = preparationFact('EnterpriseProviderTransportRequest', saved.request);
  if (request.operation !== 'prepareAction') throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
  const original = preparationFact('EnterpriseProviderActionPreparation', request.body);
  const quote = original.action === 'issue_quote_package';
  const required: readonly FieldClass[] = quote ? ['public', 'price'] : ['public'];
  const prepared = preparationFact('EnterpriseProviderPreparedAction', accepted.prepared);
  const resource = preparationFact('EnterpriseProviderResourceDescriptor', accepted.resource);
  const access = preparationFact('EnterpriseProviderResourceAccess', accepted.access);
  const checkedResource = preparationFact('EnterpriseProviderResourceDescriptor', checked.resource);
  const checkedAccess = preparationFact('EnterpriseProviderResourceAccess', checked.access);
  const material = { tenantId: accepted.tenantId, workspaceId: accepted.workspaceId, connectionId: accepted.connectionId,
    operationKey: accepted.operationKey, principalId: accepted.principalId, sessionEpoch: accepted.sessionEpoch,
    requestDigest: accepted.requestDigest, authorizationRevision: accepted.authorizationRevision, resource, access, prepared };
  const digest = sha256(material);
  const reference = resource.reference;
  if (accepted.digest !== digest || saved.id !== accepted.grantId || saved.streamVersion !== 1 || saved.tenantId !== key.tenantId
    || checked.id !== saved.id || checked.streamVersion !== 1 || checked.tenantId !== key.tenantId
    || claims.grantId !== saved.id || claims.tenantId !== key.tenantId || claims.workspaceId !== key.workspaceId
    || claims.connectionId !== key.connectionId || claims.operation !== request.operation
    || request.workspaceId !== key.workspaceId || request.connectionId !== key.connectionId
    || claims.requestDigest !== sha256(request) || claims.requestDigest !== accepted.requestDigest || claims.requestDigest !== checked.requestDigest
    || claims.authorizationRevision !== accepted.authorizationRevision || claims.authorizationRevision !== checked.authorizationRevision
    || actor.tenantId !== key.tenantId || actor.principalId !== accepted.principalId || actor.principalId !== claims.sub
    || actor.sessionEpoch !== accepted.sessionEpoch || actor.sessionEpoch !== claims.identity.sessionEpoch
    || typeof actor.sessionId !== 'string' || !actor.sessionId.trim()
    || typeof saved.permissionDigest !== 'string' || !/^[a-f0-9]{64}$/.test(saved.permissionDigest)
    || typeof saved.connectionDigest !== 'string' || !/^[a-f0-9]{64}$/.test(saved.connectionDigest)
    || original.tenantId !== key.tenantId || original.workspaceId !== key.workspaceId || original.operationKey !== key.operationKey
    || original.providerBindingVersion !== claims.bindingVersion || original.expiresAt !== prepared.expiresAt
    || reference.tenantId !== key.tenantId || reference.workspaceId !== key.workspaceId || reference.provider !== 'sales'
    || (quote ? reference.objectType !== 'quote_version' : !['customer', 'opportunity'].includes(reference.objectType))
    || sha256(original.target) !== sha256(reference) || sha256(prepared.target) !== sha256(reference)
    || sha256(resource) !== sha256(checkedResource) || sha256(access) !== sha256(checkedAccess)
    || required.some(field => !access.readableFieldClasses.includes(field) || !access.writableFieldClasses.includes(field))) {
    throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
  }
  return structuredClone({ accepted: { id, digest, tenantId: key.tenantId, workspaceId: key.workspaceId, connectionId: key.connectionId,
    operationKey: key.operationKey, principalId: claims.sub, sessionEpoch: claims.identity.sessionEpoch, identity: claims.identity,
    action: original.action, ...(quote ? { businessApprovalRef: original.businessApprovalRef } : {}),
    providerBindingVersion: claims.bindingVersion, idempotencyKey: request.idempotencyKey,
    prepared: { ...prepared, target: reference }, target: reference, resource, access }, request: original });
}
/** Reads immutable preparation provenance; E3 must separately recheck current identity, authority and expiry. */
export function readAcceptedSalesPreparation(tx: KernelTransaction, key: AcceptedSalesPreparationKey): AcceptedSalesPreparation {
  return readAcceptedSalesPreparationFacts(tx, key).accepted;
}
/** Returns protected original content only; callers must authorize its disclosure before and after external reads. */
export function readAcceptedSalesPreparationPreview(tx: KernelTransaction, key: AcceptedSalesPreparationKey): EnterpriseContractTypes['EnterpriseProviderActionPreview'] {
  const { accepted, request } = readAcceptedSalesPreparationFacts(tx, key);
  return preparationFact('EnterpriseProviderActionPreview', { request, inputDigest: accepted.prepared.inputDigest,
    ...(accepted.prepared.document ? { document: accepted.prepared.document } : {}) });
}
interface InspectedRequest {
  readonly actor: EnterpriseActor;
  readonly request: ProviderRequest;
  readonly claims: StoredRequest['claims'];
  readonly changeObjectTypes: EnterpriseContractTypes['EnterpriseProviderRequestStatus']['changeObjectTypes'];
  readonly readScope?: ReadScope;
  readonly quotePackage?: SalesQuotePackageScope;
  readonly executionApproval?: EnterpriseContractTypes['EnterpriseSalesExecutionApproval'];
  readonly receiptObjectType?: SalesReceiptTarget['objectType'];
  readonly expenseProject?: EnterpriseContractTypes['EnterpriseExpenseProjectCheck'];
  readonly projectExpenses?: EnterpriseContractTypes['EnterpriseSalesProjectExpenseQuery'];
  readonly orderBalance?: EnterpriseContractTypes['EnterpriseSalesOrderBalanceQuery'];
  readonly orderCancellation?: EnterpriseContractTypes['EnterpriseSalesOrderCancellationScope'];
  readonly orderAddition?: EnterpriseContractTypes['EnterpriseSalesOrderAdditionScope'];
}
const schemas = ENTERPRISE_PROVIDER_OPERATION_SCHEMAS;
const balanceObjectTypes = ['payment_schedule', 'receipt', 'refund', 'adjustment'];
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value));
const requestTarget = (operation: Operation, body: JsonObject): JsonObject | undefined => {
  if (operation === 'readSnapshot') return body.consistency === 'current' ? body.reference as JsonObject : body;
  return body.target as JsonObject | undefined;
};
const publicKeys = (keys: ReadonlyMap<string, KeyObject>) => [...keys].map(([id, key]) => [id, key.export({ type: 'spki', format: 'der' }).toString('base64')]).sort(([a], [b]) => a!.localeCompare(b!));
const connectionDigest = (peer: ProviderPeer) => sha256({ id: peer.id, tenantId: peer.tenantId, workspaceId: peer.workspaceId, version: peer.version, issuer: peer.issuer, audience: peer.audience, keyId: peer.keyId,
  ...(peer.endpoint === undefined ? {} : { endpoint: peer.endpoint }),
  ...(peer.allowedActions === undefined ? {} : { allowedActions: [...peer.allowedActions].sort() }),
  verificationKeys: publicKeys(peer.verificationKeys), departmentMappings: [...peer.departmentMappings ?? []].sort(([a], [b]) => a.localeCompare(b)), ...(peer.serviceIdentity ? { serviceIdentity: { issuer: peer.serviceIdentity.issuer, audience: peer.serviceIdentity.audience, subject: peer.serviceIdentity.subject, verificationKeys: publicKeys(peer.serviceIdentity.verificationKeys) } } : {}) });
function assertNotCancelled(signal?: AbortSignal): void { if (signal?.aborted) throw new EnterpriseError('FEDERATION_REQUEST_CANCELLED', 409); }
async function signingKey(read: () => Promise<KeyObject>, signal?: AbortSignal): Promise<KeyObject> {
  if (!signal) return read();
  let cancel!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => { cancel = () => reject(new EnterpriseError('FEDERATION_REQUEST_CANCELLED', 409)); });
  void stopped.catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try { assertNotCancelled(signal); return await Promise.race([read(), stopped]); }
  finally { signal.removeEventListener('abort', cancel); }
}

/** Persists transport commitments. Inspecting one never substitutes for object authorization or E3 execution admission. */
export class EnterpriseProviderRequestRegistry {
  readonly bridge: EnterpriseKernelBridge;
  constructor(readonly options: {
    store: KernelStore; repository: EnterpriseEventRepository; now?: () => string;
    connectionFor: (id: string, workspaceId: string) => ProviderPeer | undefined;
    resolveLeasedSalesRead?: (tx: KernelTransaction, records: readonly EnterpriseRecord[], boundary: LeasedReadBoundary) => LeasedSalesRead;
    resolveLeasedSalesExecution?: (tx: KernelTransaction, records: readonly EnterpriseRecord[], lease: SalesExecutionLease,
      intent: EnterpriseContractTypes['EnterpriseSalesExecutionRequest']['body']) => LeasedSalesExecution;
    resolveSalesFollowupReceipt?: (tx: KernelTransaction, records: readonly EnterpriseRecord[], scope: SalesFollowupReceiptScope,
      operationKey: string) => SalesFollowupReceiptRead;
    resolveSalesQuotePackage?: (tx: KernelTransaction, records: readonly EnterpriseRecord[], actor: EnterpriseActor,
      workspaceId: string, connectionId: string, reference: string) => SalesQuotePackageScope;
  }) {
    this.bridge = new EnterpriseKernelBridge(options);
  }
  private now(): string { return this.options.now?.() ?? new Date().toISOString(); }
  private seconds(): number { return Math.floor(Date.parse(this.now()) / 1000); }
  private peer(request: ProviderRequest): ProviderPeer {
    const peer = this.options.connectionFor(request.connectionId, request.workspaceId);
    if (!peer?.enabled || peer.id !== request.connectionId || peer.workspaceId !== request.workspaceId || !Number.isSafeInteger(peer.version) || peer.version < 1) throw new EnterpriseError('FEDERATION_CONNECTION_UNAVAILABLE', 503);
    return peer;
  }
  private request(input: ProviderRequest): ProviderRequest {
    if (!Object.hasOwn(schemas, input.operation)) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    if (input.idempotencyKey !== undefined && (!input.idempotencyKey.trim() || input.idempotencyKey.length > 200)) throw new EnterpriseError('IDEMPOTENCY_KEY_REQUIRED', 400);
    if (['prepareAction', 'executeAction'].includes(input.operation) && !input.idempotencyKey) throw new EnterpriseError('IDEMPOTENCY_KEY_REQUIRED', 400);
    return { workspaceId: input.workspaceId, connectionId: input.connectionId, operation: input.operation,
      body: parseEnterpriseContract(schemas[input.operation], structuredClone(input.body)), ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }) };
  }
  private current(tx: KernelTransaction, actor: EnterpriseActor, request: ProviderRequest) {
    const snapshot = this.bridge.snapshot(tx), identity = reduceIdentityEvents(snapshot.records), member = requireActor(identity, actor, false, this.now()), peer = this.peer(request);
    if (peer.tenantId !== actor.tenantId || identity.workspaces.get(request.workspaceId)?.mode !== 'sales') throw new EnterpriseError('FEDERATION_CONNECTION_UNAVAILABLE', 503);
    const binding = executionConfiguration(snapshot.records, request.workspaceId).binding;
    if (!binding || binding.mode !== 'sales') throw new EnterpriseError('PROVIDER_BINDING_REQUIRED', 409);
    const body = json(request.body);
    const quotePackage = request.operation === 'readPackage' ? this.quotePackageScope(tx, snapshot.records, actor, request, body) : undefined;
    const expenseProject = request.operation === 'checkExpenseProject' ? parseEnterpriseContract('EnterpriseExpenseProjectCheck', body) : undefined;
    const projectExpenses = request.operation === 'readProjectExpenses' ? parseEnterpriseContract('EnterpriseSalesProjectExpenseQuery', body) : undefined;
    const expenseScope = expenseProject ?? projectExpenses;
    if (expenseScope) this.assertExpenseProjectScope(snapshot.records, actor, binding, expenseScope);
    if (projectExpenses && !binding.bindings.some(entry => entry.objectType === 'expense' && entry.provider === 'sales' && entry.supportedPorts.includes('readSnapshot'))) {
      throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    }
    const orderBalance = request.operation === 'readOrderBalance' ? parseEnterpriseContract('EnterpriseSalesOrderBalanceQuery', body) : undefined;
    const orderCancellation = request.operation === 'checkOrderCancellation'
      ? this.orderCancellationScope(snapshot.records, actor, request.workspaceId, body) : undefined;
    const orderAddition = request.operation === 'checkOrderAddition'
      ? this.orderAdditionScope(snapshot.records, actor, request.workspaceId, body) : undefined;
    const target = quotePackage?.target ?? orderBalance?.reference ?? orderCancellation?.orderReference ?? orderAddition?.originalOrderReference ?? requestTarget(request.operation, body);
    if (body.tenantId !== undefined && body.tenantId !== actor.tenantId || body.workspaceId !== undefined && body.workspaceId !== request.workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    if (target && (target.tenantId !== actor.tenantId || target.workspaceId !== request.workspaceId || target.provider !== 'sales')) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    const port = ['readContent', 'readPackage', 'readReceiptEvidence', 'readOrderBalance', 'checkOrderCancellation', 'checkOrderAddition'].includes(request.operation) ? 'readSnapshot' : request.operation;
    const entries = binding.bindings.filter(entry => entry.provider === 'sales' && (!target || entry.objectType === target.objectType));
    if (!expenseScope && !entries.some(entry => entry.supportedPorts.includes(port as typeof entry.supportedPorts[number]))) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    if (orderBalance) {
      if (balanceObjectTypes.some(type => !binding.bindings.some(entry => entry.objectType === type && entry.provider === 'sales' && entry.supportedPorts.includes('readSnapshot')))) {
        throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
      }
      const readable = this.orderReadFields(snapshot.records, actor, orderBalance.reference);
      if (!readable.has('public') || !readable.has('price')) throw new EnterpriseError('FIELD_ACCESS_DENIED');
    }
    if (body.providerBindingVersion !== undefined && body.providerBindingVersion !== binding.streamVersion) throw new EnterpriseError('PROVIDER_BINDING_CHANGED', 409);
    if (request.operation === 'prepareAction' || request.operation === 'executeAction') {
      const action = body.action as SalesProviderAction;
      if (peer.allowedActions && !peer.allowedActions.includes(action) || !entries.some(entry => entry.allowedActions.includes(action))) {
        throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
      }
    }
    const permissionDigest = executionPermissionDigest(snapshot.records, actor.principalId, request.workspaceId);
    const access = reduceAccessEvents(snapshot.records);
    const active = [...access.roles.values(), ...access.grants.values()].filter(grant => grant.principalId === actor.principalId
      && grant.workspaceId === request.workspaceId && !grant.revokedAt && Date.parse(grant.expiresAt) > Date.parse(this.now())).map(grant => grant.id).sort();
    const authorizationRevision = sha256({ permissionDigest, active, identity: [member.issuer, member.subject, member.sessionEpoch],
      connection: connectionDigest(peer), bindingVersion: binding.streamVersion, ...(quotePackage ? { quotePackage } : {}),
      ...(expenseProject ? { expenseProject } : {}), ...(projectExpenses ? { projectExpenses } : {}), ...(orderBalance ? { orderBalance } : {}),
      ...(orderCancellation ? { orderCancellation } : {}), ...(orderAddition ? { orderAddition } : {}) });
    return { snapshot, identity, member, peer, binding, permissionDigest, authorizationRevision, quotePackage, expenseProject, projectExpenses, orderBalance, orderCancellation, orderAddition };
  }
  private orderAdditionScope(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, body: unknown) {
    const { changeReference, originalOrderReference } = parseEnterpriseContract('EnterpriseSalesOrderAdditionCheck', body);
    if ([changeReference, originalOrderReference].some(reference => reference.tenantId !== actor.tenantId || reference.workspaceId !== workspaceId)) {
      throw new EnterpriseError('OBJECT_SCOPE_MISMATCH', 403);
    }
    const change = executionBusinessObject(records, changeReference);
    executionObjectAccess(records, actor, change, 'write', ['status', 'project', 'order', 'changeKind', 'commercialDescription'], this.now());
    const projectReference = parseEnterpriseContract('BusinessObjectRef', change.value.project);
    if (projectReference.objectType !== 'project' || projectReference.tenantId !== actor.tenantId || projectReference.workspaceId !== workspaceId) {
      throw new EnterpriseError('OBJECT_SCOPE_MISMATCH', 403);
    }
    const project = executionBusinessObject(records, projectReference, false);
    executionObjectAccess(records, actor, project, 'write', ['order', 'scopeLines', 'status'], this.now());
    const order = this.orderReadFields(records, actor, originalOrderReference);
    if (!order.has('public') || !order.has('price')) throw new EnterpriseError('FIELD_ACCESS_DENIED');
    if (change.value.kind !== 'sales_order_revision' || change.value.status !== 'awaiting_external' || project.value.status !== 'active'
      || sha256(change.value.order) !== sha256(originalOrderReference) || sha256(project.value.order) !== sha256(originalOrderReference)) {
      throw new EnterpriseError('SALES_ORDER_ADDITION_MISMATCH', 409);
    }
    return parseEnterpriseContract('EnterpriseSalesOrderAdditionScope', { changeReference, originalOrderReference, changeKind: change.value.changeKind });
  }
  private orderCancellationScope(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, body: unknown) {
    const { changeReference } = parseEnterpriseContract('EnterpriseSalesOrderCancellationCheck', body);
    if (changeReference.tenantId !== actor.tenantId || changeReference.workspaceId !== workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH', 403);
    const change = executionBusinessObject(records, changeReference);
    if (change.value.preparedByPrincipalId !== actor.principalId) throw new EnterpriseError('OBJECT_ACCESS_DENIED', 403);
    executionObjectAccess(records, actor, change, 'write', ['status', 'cancelledLines'], this.now());
    const project = executionBusinessObject(records, parseEnterpriseContract('BusinessObjectRef', change.value.project), false);
    executionObjectAccess(records, actor, project, 'write', ['scopeLines', 'status'], this.now());
    const scope = parseEnterpriseContract('EnterpriseSalesOrderCancellationScope', { changeReference, projectReference: project.reference,
      orderReference: change.value.order, cancelledLines: change.value.cancelledLines, deliveredLines: change.value.deliveredLines });
    const order = this.orderReadFields(records, actor, scope.orderReference);
    if (!order.has('public') || !order.has('price')) throw new EnterpriseError('FIELD_ACCESS_DENIED');
    if (change.value.kind !== 'sales_order_cancellation' || change.value.status !== 'awaiting_external'
      || project.value.status !== 'scope_pending' || project.value.changeRequestId !== change.reference.objectId
      || sha256(project.value.order) !== sha256(scope.orderReference)) throw new EnterpriseError('SALES_CANCELLATION_MISMATCH', 409);
    return scope;
  }
  private orderReadFields(records: readonly EnterpriseRecord[], actor: EnterpriseActor,
    reference: EnterpriseContractTypes['EnterpriseSalesOrderBalanceQuery']['reference']): ReadonlySet<FieldClass> {
    return resolveObjectAccess(records, actor, { tenantId: reference.tenantId, workspaceId: reference.workspaceId,
      objectType: 'order', objectId: reference.objectId, orderId: reference.objectId, fieldClasses: {} }, 'read', this.now());
  }
  private assertExpenseProjectScope(records: readonly EnterpriseRecord[], actor: EnterpriseActor, binding: ReturnType<typeof executionConfiguration>['binding'],
    { projectReference, orderReference }: EnterpriseContractTypes['EnterpriseSalesProjectExpenseQuery']): void {
    if (!binding?.bindings.some(entry => entry.objectType === 'order' && entry.provider === 'sales' && entry.supportedPorts.includes('readSnapshot'))
      || !binding.bindings.some(entry => entry.objectType === 'expense' && entry.provider === 'sales')) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    if ([projectReference, orderReference].some(reference => reference.tenantId !== actor.tenantId || reference.workspaceId !== binding.workspaceId)) {
      throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    }
    const current = executionBusinessObject(records, projectReference, false);
    const actual = parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference: current.value.order, consistency: 'current' }).reference;
    const project = businessAccessDescriptor(current);
    const allowed = resolveObjectAccess(records, actor, { ...project, orderId: actual.objectId }, 'read', this.now());
    const orderFields = this.orderReadFields(records, actor, actual);
    if (!allowed.has('public') || !allowed.has('cost') || !orderFields.has('public') || !orderFields.has('price')) throw new EnterpriseError('FIELD_ACCESS_DENIED');
    if (current.value.status !== 'active' || sha256(current.reference) !== sha256(projectReference) || sha256(actual) !== sha256(orderReference)) {
      throw new EnterpriseError('EXPENSE_PROJECT_SCOPE_MISMATCH', 409);
    }
  }
  private quotePackageScope(tx: KernelTransaction, records: readonly EnterpriseRecord[], actor: EnterpriseActor, request: ProviderRequest, body: JsonObject): SalesQuotePackageScope {
    const { reference } = parseEnterpriseContract('EnterpriseProviderContentQuery', body), resolve = this.options.resolveSalesQuotePackage;
    if (!resolve) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    const scope = resolve(tx, records, actor, request.workspaceId, request.connectionId, reference);
    if (scope.target.provider !== 'sales' || scope.target.objectType !== 'quote_version' || scope.document.protectedContentRef !== reference) {
      throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
    }
    return scope;
  }
  private assertRecord(tx: KernelTransaction, saved: StoredRequest) {
    if ([saved.lease, saved.salesExecutionLease, saved.salesFollowupReceiptScope].filter(Boolean).length > 1
      || saved.request.operation === 'executeAction' && !saved.salesExecutionLease
      || saved.salesExecutionApproval && !saved.salesExecutionLease
      || saved.salesExecutionLease && saved.request.operation !== 'executeAction') throw new EnterpriseError('FEDERATION_EXECUTION_AUTHORITY_REQUIRED', 403);
    if (saved.request.operation === 'getReceipt' && !saved.salesFollowupReceiptScope
      || saved.salesFollowupReceiptScope && (saved.request.operation !== 'getReceipt' || !saved.salesFollowupReceiptTarget)
      || saved.salesFollowupReceiptTarget && !saved.salesFollowupReceiptScope) throw new EnterpriseError('FEDERATION_RECEIPT_AUTHORITY_REQUIRED', 403);
    const current = this.current(tx, saved.actor, saved.request);
    const lease = saved.lease && this.leasedRead(tx, saved.lease, saved.request);
    const execution = saved.salesExecutionLease && this.leasedExecution(tx, saved.salesExecutionLease, saved.request);
    const receipt = saved.salesFollowupReceiptScope && this.receiptRead(tx, saved.salesFollowupReceiptScope, saved.request);
    const revision = lease ? sha256(['leased-sales-source', current.authorizationRevision, lease.authorizationDigest]) : current.authorizationRevision;
    if (lease && sha256(lease.actor) !== sha256(saved.actor) || execution && (sha256(execution.actor) !== sha256(saved.actor)
      || sha256(execution.approval ?? null) !== sha256(saved.salesExecutionApproval ?? null)
      || saved.claims.exp * 1000 > Date.parse(execution.expiresAt))
      || receipt && (sha256(receipt.actor) !== sha256(saved.actor) || sha256(receipt.target) !== sha256(saved.salesFollowupReceiptTarget))
      || current.permissionDigest !== saved.permissionDigest || revision !== saved.claims.authorizationRevision || connectionDigest(current.peer) !== saved.connectionDigest || current.binding.streamVersion !== saved.claims.bindingVersion
      || current.member.issuer !== saved.claims.identity.issuer || current.member.subject !== saved.claims.identity.subject) throw new EnterpriseError('FEDERATION_CONTEXT_CHANGED', 409);
    if (this.seconds() >= saved.claims.exp) throw new EnterpriseError('FEDERATION_TOKEN_EXPIRED', 401);
    return { ...current, ...(lease ? { readScope: lease.readScope } : {}), ...(receipt ? { receiptTarget: receipt.target } : {}),
      ...(execution?.approval ? { executionApproval: execution.approval } : {}) };
  }
  private receiptRequest(raw: ProviderRequest): EnterpriseContractTypes['EnterpriseSalesFollowupReceiptRequest'] {
    try { return parseEnterpriseContract('EnterpriseSalesFollowupReceiptRequest', structuredClone(raw)); }
    catch { throw new EnterpriseError('INVALID_BODY', 400); }
  }
  private receiptScope(raw: SalesFollowupReceiptScope): SalesFollowupReceiptScope {
    if (!raw || ![raw.tenantId, raw.workspaceId, raw.principalId, raw.authorityRevisionId].every(value => typeof value === 'string'
      && value.trim().length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value))
      || !Number.isSafeInteger(raw.sessionEpoch) || raw.sessionEpoch < 1) throw new EnterpriseError('FEDERATION_RECEIPT_AUTHORITY_REQUIRED', 403);
    return { tenantId: raw.tenantId, workspaceId: raw.workspaceId, principalId: raw.principalId,
      sessionEpoch: raw.sessionEpoch, authorityRevisionId: raw.authorityRevisionId };
  }
  private receiptRead(tx: KernelTransaction, rawScope: SalesFollowupReceiptScope, raw: ProviderRequest): SalesFollowupReceiptRead {
    const scope = this.receiptScope(rawScope), request = this.receiptRequest(raw), resolve = this.options.resolveSalesFollowupReceipt;
    if (!resolve) throw new EnterpriseError('FEDERATION_RECEIPT_READ_UNCONFIGURED', 503);
    if (scope.workspaceId !== request.workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    const result = resolve(tx, this.bridge.snapshot(tx).records, scope, request.body.operationKey);
    let target: EnterpriseContractTypes['ExternalObjectRef'];
    try { target = parseEnterpriseContract('ExternalObjectRef', result?.target); }
    catch { throw new EnterpriseError('FEDERATION_RECEIPT_SCOPE_MISMATCH', 403); }
    if (!result.actor || result.actor.sessionId !== undefined || result.actor.tenantId !== scope.tenantId
      || result.actor.principalId !== scope.principalId || result.actor.sessionEpoch !== scope.sessionEpoch
      || result.workspaceId !== scope.workspaceId || result.connectionId !== request.connectionId
      || target.provider !== 'sales' || !['customer', 'opportunity', 'quote_version'].includes(target.objectType) || target.tenantId !== scope.tenantId || target.workspaceId !== scope.workspaceId) {
      throw new EnterpriseError('FEDERATION_RECEIPT_SCOPE_MISMATCH', 403);
    }
    return result;
  }
  async issueSalesFollowupReceipt(rawScope: SalesFollowupReceiptScope, raw: ProviderRequest, signal?: AbortSignal): Promise<{ token: string; grantId: string; expiresAt: string }> {
    assertNotCancelled(signal);
    const scope = this.receiptScope(rawScope), request = this.receiptRequest(raw), id = 'sales-receipt-grant:' + randomUUID();
    const saved = await this.bridge.store.transact(scope.tenantId, tx => {
      const result = this.receiptRead(tx, scope, request), actor = result.actor, current = this.current(tx, actor, request);
      const claims = parseEnterpriseContract('EnterpriseProviderDelegation', { version: 1, iss: current.peer.issuer, aud: current.peer.audience,
        sub: actor.principalId, iat: this.seconds(), exp: this.seconds() + 30, jti: randomUUID(), tenantId: scope.tenantId,
        workspaceId: request.workspaceId, connectionId: request.connectionId, bindingVersion: current.binding.streamVersion,
        identity: { issuer: current.member.issuer, subject: current.member.subject, sessionEpoch: actor.sessionEpoch }, grantId: id,
        authorizationRevision: current.authorizationRevision, operation: request.operation, requestDigest: sha256(request) });
      const value: StoredRequest = { id, streamVersion: 1, tenantId: scope.tenantId, actor: structuredClone(actor), request,
        permissionDigest: current.permissionDigest, connectionDigest: connectionDigest(current.peer), claims,
        salesFollowupReceiptScope: scope, salesFollowupReceiptTarget: structuredClone(result.target) };
      const check = () => { assertNotCancelled(signal); this.assertRecord(tx, value); };
      check(); tx.beforeCommit!(check);
      tx.putProjection(PROVIDER_REQUEST_NAMESPACE, id, json(value));
      appendKernelEvent(tx, { tenantId: scope.tenantId, aggregateType: PROVIDER_REQUEST_NAMESPACE, aggregateId: id, expectedStreamVersion: 0,
        type: 'federation.request_recorded', actorId: actor.principalId, generation: 0, correlationId: id, publicPayload: {} });
      return value;
    });
    return this.signRecordedRequest(saved, signal);
  }
  private executionRequest(raw: ProviderRequest): EnterpriseContractTypes['EnterpriseSalesExecutionRequest'] {
    let request: EnterpriseContractTypes['EnterpriseSalesExecutionRequest'];
    try { request = parseEnterpriseContract('EnterpriseSalesExecutionRequest', structuredClone(raw)); }
    catch { throw new EnterpriseError('INVALID_BODY', 400); }
    if (request.idempotencyKey !== request.body.operationKey) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
    if (request.workspaceId !== request.body.workspaceId || request.body.target.tenantId !== request.body.tenantId
      || request.body.target.workspaceId !== request.workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    return request;
  }
  private executionLease(input: SalesExecutionLease): SalesExecutionLease {
    const validId = (value: unknown) => typeof value === 'string' && value.trim().length > 0 && value.length <= 200
      && !/[\u0000-\u001f\u007f]/u.test(value);
    if (!input || !validId(input.jobId) || !validId(input.workerId) || !Number.isSafeInteger(input.fencingToken) || input.fencingToken < 1) {
      throw new EnterpriseError('ACTION_LEASE_REQUIRED', 409);
    }
    return { jobId: input.jobId, workerId: input.workerId, fencingToken: input.fencingToken };
  }
  private leasedExecution(tx: KernelTransaction, rawLease: SalesExecutionLease, raw: ProviderRequest): LeasedSalesExecution {
    const request = this.executionRequest(raw), lease = this.executionLease(rawLease);
    const resolve = this.options.resolveLeasedSalesExecution;
    if (!resolve) throw new EnterpriseError('FEDERATION_LEASED_EXECUTION_UNCONFIGURED', 503);
    const result = resolve(tx, this.bridge.snapshot(tx).records, lease, request.body);
    if (!result?.actor || result.actor.tenantId !== request.body.tenantId || result.actor.sessionId !== undefined
      || result.workspaceId !== request.workspaceId || result.connectionId !== request.connectionId
      || (request.body.action === 'issue_quote_package') !== Boolean(result.approval)
      || result.approval && result.approval.approvalId !== request.body.executionApprovalRef
      || !Number.isFinite(Date.parse(result.expiresAt)) || Date.parse(result.expiresAt) <= Date.parse(this.now())) {
      throw new EnterpriseError('FEDERATION_EXECUTION_SCOPE_MISMATCH', 403);
    }
    return result;
  }
  async issueLeasedSalesExecution(rawLease: SalesExecutionLease, raw: ProviderRequest, signal?: AbortSignal): Promise<{ token: string; grantId: string; expiresAt: string }> {
    assertNotCancelled(signal);
    const request = this.executionRequest(raw), lease = this.executionLease(rawLease), tenantId = request.body.tenantId;
    const id = 'leased-sales-execution-grant:' + sha256([tenantId, request.body.id, lease.jobId, lease.fencingToken]);
    const saved = await this.bridge.store.transact(tenantId, tx => {
      const result = this.leasedExecution(tx, lease, request), actor = result.actor, current = this.current(tx, actor, request);
      if (tx.getProjection(PROVIDER_REQUEST_NAMESPACE, id)) throw new EnterpriseError('FEDERATION_LEASED_EXECUTION_ALREADY_ISSUED', 409);
      const expiresAt = Math.min(Date.parse(result.expiresAt), Date.parse(request.body.expiresAt), Date.parse(this.now()) + 30000);
      const claims = parseEnterpriseContract('EnterpriseProviderDelegation', { version: 1, iss: current.peer.issuer, aud: current.peer.audience,
        sub: actor.principalId, iat: this.seconds(), exp: Math.floor(expiresAt / 1000), jti: randomUUID(), tenantId, workspaceId: request.workspaceId,
        connectionId: request.connectionId, bindingVersion: current.binding.streamVersion,
        identity: { issuer: current.member.issuer, subject: current.member.subject, sessionEpoch: actor.sessionEpoch }, grantId: id,
        authorizationRevision: current.authorizationRevision, operation: request.operation, requestDigest: sha256(request) });
      const value: StoredRequest = { id, streamVersion: 1, tenantId, actor: structuredClone(actor), request,
        permissionDigest: current.permissionDigest, connectionDigest: connectionDigest(current.peer), claims, salesExecutionLease: lease,
        ...(result.approval ? { salesExecutionApproval: result.approval } : {}) };
      const check = () => { assertNotCancelled(signal); this.assertRecord(tx, value); };
      check(); tx.beforeCommit!(check);
      tx.putProjection(PROVIDER_REQUEST_NAMESPACE, id, json(value));
      appendKernelEvent(tx, { tenantId, aggregateType: PROVIDER_REQUEST_NAMESPACE, aggregateId: id, expectedStreamVersion: 0,
        type: 'federation.request_recorded', actorId: actor.principalId, generation: 0, correlationId: id, publicPayload: {} });
      return value;
    });
    return this.signRecordedRequest(saved, signal);
  }
  private leasedRead(tx: KernelTransaction, boundary: LeasedReadBoundary, request: ProviderRequest): LeasedSalesRead {
    if (request.operation !== 'listChanges' || request.idempotencyKey !== undefined) throw new EnterpriseError('FEDERATION_READ_SCOPE_MISMATCH', 403);
    const resolve = this.options.resolveLeasedSalesRead;
    if (!resolve) throw new EnterpriseError('FEDERATION_LEASED_READ_UNCONFIGURED', 503);
    const value = resolve(tx, this.bridge.snapshot(tx).records, boundary);
    if (value.actor.tenantId !== boundary.tenantId || value.actor.sessionId !== undefined || value.workspaceId !== request.workspaceId
      || value.sourceId !== 'sales:' + request.connectionId || value.requestDigest !== sha256({
        operation: 'listChanges', workspaceId: request.workspaceId, sourceId: value.sourceId, cursor: json(request.body).cursor,
      }) || !value.readScope.length || value.readScope.length > 100) {
      throw new EnterpriseError('FEDERATION_READ_SCOPE_MISMATCH', 403);
    }
    return value;
  }
  async issueLeasedSalesRead(boundary: LeasedReadBoundary, raw: ProviderRequest, signal?: AbortSignal): Promise<{ token: string; grantId: string; expiresAt: string }> {
    assertNotCancelled(signal);
    const request = this.request(raw);
    const { id: readId, tenantId, jobId, workerId, fencingToken, authorityDigest } = boundary;
    const lease: LeasedReadBoundary = { id: readId, tenantId, jobId, workerId, fencingToken, authorityDigest };
    const id = 'leased-provider-grant:' + sha256([tenantId, readId, jobId, fencingToken]);
    const saved = await this.bridge.store.transact(tenantId, tx => {
      const result = this.leasedRead(tx, lease, request), actor = result.actor, current = this.current(tx, actor, request);
      if (tx.getProjection(PROVIDER_REQUEST_NAMESPACE, id)) throw new EnterpriseError('FEDERATION_LEASED_READ_ALREADY_ISSUED', 409);
      const expiresAt = Math.min(Date.parse(result.expiresAt), Date.parse(this.now()) + 30000);
      const claims = parseEnterpriseContract('EnterpriseProviderDelegation', { version: 1, iss: current.peer.issuer, aud: current.peer.audience,
        sub: actor.principalId, iat: this.seconds(), exp: Math.floor(expiresAt / 1000), jti: randomUUID(), tenantId, workspaceId: request.workspaceId,
        connectionId: request.connectionId, bindingVersion: current.binding.streamVersion,
        identity: { issuer: current.member.issuer, subject: current.member.subject, sessionEpoch: actor.sessionEpoch }, grantId: id,
        authorizationRevision: sha256(['leased-sales-source', current.authorizationRevision, result.authorizationDigest]),
        operation: request.operation, requestDigest: sha256(request) });
      const value: StoredRequest = { id, streamVersion: 1, tenantId, actor: structuredClone(actor), request,
        permissionDigest: current.permissionDigest, connectionDigest: connectionDigest(current.peer), claims, lease };
      const check = () => { assertNotCancelled(signal); this.assertRecord(tx, value); };
      check(); tx.beforeCommit!(check);
      tx.putProjection(PROVIDER_REQUEST_NAMESPACE, id, json(value));
      appendKernelEvent(tx, { tenantId, aggregateType: PROVIDER_REQUEST_NAMESPACE, aggregateId: id, expectedStreamVersion: 0,
        type: 'federation.request_recorded', actorId: actor.principalId, generation: 0, correlationId: id, publicPayload: {} });
      return value;
    });
    return this.signRecordedRequest(saved, signal);
  }
  async issueInteractive(actor: EnterpriseActor, raw: ProviderRequest, signal?: AbortSignal): Promise<{ token: string; grantId: string; expiresAt: string }> {
    assertNotCancelled(signal);
    if (!actor.sessionId) throw new EnterpriseError('FEDERATION_SESSION_REQUIRED', 401);
    if (raw.operation === 'executeAction') throw new EnterpriseError('FEDERATION_EXECUTION_AUTHORITY_REQUIRED', 403);
    if (raw.operation === 'getReceipt') throw new EnterpriseError('FEDERATION_RECEIPT_AUTHORITY_REQUIRED', 403);
    const request = this.request(raw), id = 'provider-grant:' + randomUUID();
    const saved = await this.bridge.store.transact(actor.tenantId, tx => {
      const current = this.current(tx, actor, request), access = reduceAccessEvents(current.snapshot.records);
      const session = current.identity.sessions.get(actor.sessionId!)!;
      const deadlines = [Date.parse(this.now()) + 30000, Date.parse(session.expiresAt)];
      for (const grant of [...access.roles.values(), ...access.grants.values()]) if (grant.principalId === actor.principalId && grant.workspaceId === request.workspaceId && !grant.revokedAt && Date.parse(grant.expiresAt) > Date.parse(this.now())) deadlines.push(Date.parse(grant.expiresAt));
      const claims = parseEnterpriseContract('EnterpriseProviderDelegation', { version: 1, iss: current.peer.issuer, aud: current.peer.audience, sub: actor.principalId, iat: this.seconds(), exp: Math.floor(Math.min(...deadlines) / 1000), jti: randomUUID(),
        tenantId: actor.tenantId, workspaceId: request.workspaceId, connectionId: request.connectionId, bindingVersion: current.binding.streamVersion,
        identity: { issuer: current.member.issuer, subject: current.member.subject, sessionEpoch: actor.sessionEpoch }, grantId: id, authorizationRevision: current.authorizationRevision, operation: request.operation, requestDigest: sha256(request) });
      const value: StoredRequest = { id, streamVersion: 1, tenantId: actor.tenantId, actor: structuredClone(actor), request, permissionDigest: current.permissionDigest, connectionDigest: connectionDigest(current.peer), claims };
      const check = () => { assertNotCancelled(signal); this.assertRecord(tx, value); };
      check(); tx.beforeCommit!(check);
      tx.putProjection(PROVIDER_REQUEST_NAMESPACE, id, json(value));
      appendKernelEvent(tx, { tenantId: actor.tenantId, aggregateType: PROVIDER_REQUEST_NAMESPACE, aggregateId: id, expectedStreamVersion: 0, type: 'federation.request_recorded', actorId: actor.principalId, generation: 0, correlationId: id, publicPayload: {} });
      return value;
    });
    return this.signRecordedRequest(saved, signal);
  }
  private async signRecordedRequest(saved: StoredRequest, signal?: AbortSignal) {
    assertNotCancelled(signal);
    const peer = this.peer(saved.request), privateKey = await signingKey(() => peer.signingKey(), signal);
    await this.bridge.store.transact(saved.tenantId, tx => { const check = () => { assertNotCancelled(signal); this.assertRecord(tx, saved); }; check(); tx.beforeCommit!(check); });
    assertNotCancelled(signal);
    const token = signProviderAssertion('delegation', saved.claims, { issuer: peer.issuer, audience: peer.audience, connectionId: peer.id, now: () => this.seconds(), keyId: peer.keyId, privateKey });
    return { token, grantId: saved.id, expiresAt: new Date(saved.claims.exp * 1000).toISOString() };
  }
  async inspectCurrent(token: string, raw: ProviderRequest, options?: { readonly preparedAction?: PreparedAction; readonly signal?: AbortSignal }): Promise<InspectedRequest> {
    const request = this.request(raw), peer = this.peer(request);
    const claims = verifyProviderAssertion('delegation', token, { issuer: peer.issuer, audience: peer.audience, connectionId: peer.id, now: () => this.seconds(), keys: peer.verificationKeys });
    if (claims.tenantId !== peer.tenantId || claims.workspaceId !== request.workspaceId || claims.operation !== request.operation || claims.requestDigest !== sha256(request)) throw new EnterpriseError('FEDERATION_REQUEST_MISMATCH', 409);
    const prepared = options?.preparedAction === undefined ? undefined : parseEnterpriseContract('EnterpriseProviderPreparedAction', options.preparedAction);
    return this.bridge.store.transact(peer.tenantId, tx => {
      const saved = tx.getProjection<StoredRequest>(PROVIDER_REQUEST_NAMESPACE, claims.grantId);
      if (!saved || sha256(saved.claims) !== sha256(claims) || sha256(saved.request) !== claims.requestDigest || saved.actor.principalId !== claims.sub) throw new EnterpriseError('FEDERATION_REQUEST_MISMATCH', 409);
      const check = () => {
        assertNotCancelled(options?.signal);
        const current = this.assertRecord(tx, saved);
        return { ...current, preparation: prepared ? this.preparationResource(tx, saved, prepared) : undefined };
      };
      const { binding, readScope, preparation, quotePackage, executionApproval, receiptTarget, expenseProject, projectExpenses, orderBalance, orderCancellation, orderAddition } = check();
      if (prepared && preparation) this.acceptPreparation(tx, saved, preparation, prepared);
      tx.beforeCommit!(() => { check(); });
      const changeObjectTypes = binding.bindings
        .filter(entry => entry.provider === 'sales' && entry.supportedPorts.includes('listChanges')
          && (!readScope || readScope.some(scope => scope.objectType === entry.objectType)))
        .map(entry => entry.objectType).sort();
      return structuredClone({ actor: saved.actor, request: saved.request, claims: saved.claims, changeObjectTypes, ...(readScope ? { readScope } : {}),
        ...(quotePackage ? { quotePackage } : {}), ...(executionApproval ? { executionApproval } : {}),
        ...(expenseProject ? { expenseProject } : {}),
        ...(projectExpenses ? { projectExpenses } : {}),
        ...(orderBalance ? { orderBalance } : {}),
        ...(orderCancellation ? { orderCancellation } : {}),
        ...(orderAddition ? { orderAddition } : {}),
        ...(receiptTarget ? { receiptObjectType: receiptTarget.objectType } : {}) });
    });
  }
  private preparationResource(tx: KernelTransaction, saved: StoredRequest, prepared: PreparedAction): PreparationResource {
    const checked = tx.getProjection<PreparationResource>(preparationResourceNamespace, saved.id);
    const input = json(saved.request.body), target = requestTarget(saved.request.operation, input);
    const required: readonly FieldClass[] = input.action === 'issue_quote_package' ? ['public', 'price'] : ['public'];
    if (saved.request.operation !== 'prepareAction' || !checked || checked.id !== saved.id || checked.tenantId !== saved.tenantId
      || checked.authorizationRevision !== saved.claims.authorizationRevision || checked.requestDigest !== saved.claims.requestDigest
      || !target || sha256(checked.resource.reference) !== sha256(target) || required.some(field => !checked.access.readableFieldClasses.includes(field)
        || !checked.access.writableFieldClasses.includes(field))) throw new EnterpriseError('FEDERATION_PREPARATION_RESOURCE_REQUIRED', 409);
    const original = parseEnterpriseContract('EnterpriseProviderActionPreparation', saved.request.body);
    if (sha256(prepared.target) !== sha256(original.target) || prepared.expiresAt !== original.expiresAt) throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
    if (prepared.document && (original.action !== 'issue_quote_package' || !prepared.document.byteLength || !prepared.document.rendererVersion
      || !prepared.document.rendererInputDigest || original.input.format === 'pdf' && !prepared.document.fontSha256)) {
      throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
    }
    if (Date.parse(prepared.expiresAt) <= Date.parse(this.now())) throw new EnterpriseError('ACTION_EXPIRED', 409);
    return checked;
  }
  private acceptPreparation(tx: KernelTransaction, saved: StoredRequest, checked: PreparationResource, prepared: PreparedAction): void {
    const { operationKey, workspaceId } = parseEnterpriseContract('EnterpriseProviderActionPreparation', saved.request.body);
    const { principalId, sessionEpoch } = saved.actor;
    const material = { tenantId: saved.tenantId, workspaceId, connectionId: saved.request.connectionId, operationKey, principalId, sessionEpoch,
      requestDigest: saved.claims.requestDigest, authorizationRevision: saved.claims.authorizationRevision, resource: checked.resource, access: checked.access, prepared };
    const id = sha256([saved.tenantId, workspaceId, material.connectionId, operationKey]), digest = sha256(material);
    const previous = tx.getProjection<{ digest: string }>(acceptedPreparationNamespace, id);
    if (prepared.document) {
      const pointerId = quoteReferenceId(saved.tenantId, workspaceId, saved.request.connectionId, prepared.document.protectedContentRef);
      const pointer = tx.getProjection<{ operationKey: string; digest: string }>(quotePackageNamespace, pointerId);
      if (pointer && (pointer.operationKey !== operationKey || pointer.digest !== digest)) throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
      if (!pointer) tx.putProjection(quotePackageNamespace, pointerId, { operationKey, digest });
    }
    if (previous) {
      if (previous.digest !== digest) throw new EnterpriseError('FEDERATION_PREPARATION_CHANGED', 409);
      return;
    }
    tx.putProjection(acceptedPreparationNamespace, id, { ...material, id, digest, streamVersion: 1, grantId: saved.id });
    appendKernelEvent(tx, { tenantId: saved.tenantId, aggregateType: acceptedPreparationNamespace, aggregateId: id, expectedStreamVersion: 0,
      type: 'federation.preparation_accepted', actorId: principalId, generation: 0, correlationId: id, publicPayload: {} });
  }
  private serviceProof(verificationToken: string, delegation: string, request: ProviderRequest, resource?: EnterpriseContractTypes['EnterpriseProviderResourceDescriptor']) {
    const peer = this.peer(request), remote = peer.serviceIdentity;
    if (!remote?.verificationKeys.size) throw new EnterpriseError('FEDERATION_SERVICE_UNCONFIGURED', 503);
    const proof = verifyProviderAssertion('verification', verificationToken, { issuer: remote.issuer, audience: remote.audience, connectionId: peer.id, now: () => this.seconds(), keys: remote.verificationKeys });
    if (proof.sub !== remote.subject) throw new EnterpriseError('FEDERATION_SERVICE_MISMATCH', 403);
    if (proof.requestDigest !== sha256({ delegation, request, ...(resource === undefined ? {} : { resource }) })) throw new EnterpriseError('FEDERATION_REQUEST_MISMATCH', 409);
    return { peer, proof };
  }
  async inspectFromPeer(verificationToken: string, delegation: string, raw: ProviderRequest, resource?: EnterpriseContractTypes['EnterpriseProviderResourceDescriptor']): Promise<InspectedRequest> {
    const request = this.request(raw), { peer, proof } = this.serviceProof(verificationToken, delegation, request, resource);
    const inspected = await this.inspectCurrent(delegation, request);
    if (proof.delegationId !== inspected.claims.jti) throw new EnterpriseError('FEDERATION_REQUEST_MISMATCH', 409);
    if (connectionDigest(this.peer(request)) !== connectionDigest(peer)) throw new EnterpriseError('FEDERATION_CONTEXT_CHANGED', 409);
    if (this.seconds() >= proof.exp) throw new EnterpriseError('FEDERATION_TOKEN_EXPIRED', 401);
    return inspected;
  }
  async checkResourceFromPeer(verificationToken: string, delegation: string, raw: ProviderRequest, input: unknown): Promise<EnterpriseContractTypes['EnterpriseProviderResourceAccess']> {
    const resource = structuredClone(parseEnterpriseContract('EnterpriseProviderResourceDescriptor', input));
    const inspected = await this.inspectFromPeer(verificationToken, delegation, raw, resource);
    return this.bridge.store.transact(inspected.actor.tenantId, tx => {
      const saved = tx.getProjection<StoredRequest>(PROVIDER_REQUEST_NAMESPACE, inspected.claims.grantId);
      if (!saved || sha256(saved.claims) !== sha256(inspected.claims)) throw new EnterpriseError('FEDERATION_REQUEST_MISMATCH', 409);
      const check = () => {
        const { proof } = this.serviceProof(verificationToken, delegation, saved.request, resource);
        if (proof.delegationId !== saved.claims.jti) throw new EnterpriseError('FEDERATION_REQUEST_MISMATCH', 409);
        const current = this.assertRecord(tx, saved), reference = resource.reference;
        if (reference.provider !== 'sales' || reference.tenantId !== saved.actor.tenantId || reference.workspaceId !== saved.request.workspaceId
          || !current.binding.bindings.some(entry => entry.provider === 'sales' && entry.objectType === reference.objectType)) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
        if (current.readScope && !current.readScope.some(scope => scope.objectType === reference.objectType && scope.objectId === reference.objectId)) {
          throw new EnterpriseError('OBJECT_ACCESS_DENIED', 403);
        }
        if (current.projectExpenses) {
          const { projectReference, orderReference } = current.projectExpenses;
          if (reference.objectType !== 'expense' || !('projectReference' in resource)
            || !sameEnterpriseObject(resource.projectReference, projectReference) || resource.orderId !== orderReference.objectId
            || sha256(resource.orderRelations.currentOrder.reference) !== sha256(orderReference)
            || sha256(resource.orderRelations.currentRootReference) !== sha256(reference)) {
            throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
          }
        }
        if (current.orderBalance && (!balanceObjectTypes.includes(reference.objectType) || !('orderRelations' in resource)
          || resource.orderId !== current.orderBalance.reference.objectId
          || sha256(resource.orderRelations.currentOrder.reference) !== sha256(current.orderBalance.reference)
          || sha256(resource.orderRelations.currentRootReference) !== sha256(reference))) {
          throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
        }
        const port = ['readContent', 'readPackage', 'readReceiptEvidence', 'readProjectExpenses', 'readOrderBalance'].includes(saved.request.operation) ? 'readSnapshot' : saved.request.operation;
        if (!current.binding.bindings.some(entry => entry.provider === 'sales' && entry.objectType === reference.objectType && entry.supportedPorts.includes(port as typeof entry.supportedPorts[number]))) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
        const body = json(saved.request.body), target = current.receiptTarget ?? current.quotePackage?.target ?? requestTarget(saved.request.operation, body);
        if (target && sha256(target) !== sha256(reference)) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
        if (reference.objectType === 'order' && resource.orderId !== null && resource.orderId !== reference.objectId) {
          throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
        }
        type Subject = Pick<EnterpriseContractTypes['EnterpriseProviderResourceDescriptor'], 'reference' | 'ownerIdentity' | 'departmentId' | 'orderId'>;
        const descriptorFor = (subject: Subject): ObjectAccessDescriptor => {
          const owners = subject.ownerIdentity ? [...current.identity.members.values()].filter(member => member.issuer === subject.ownerIdentity!.issuer && member.subject === subject.ownerIdentity!.subject) : [];
          if (owners.length > 1) throw new EnterpriseError('FEDERATION_IDENTITY_AMBIGUOUS', 503);
          const departmentId = subject.departmentId ? current.peer.departmentMappings?.get(subject.departmentId) : undefined;
          return { tenantId: subject.reference.tenantId, workspaceId: subject.reference.workspaceId, objectType: subject.reference.objectType, objectId: subject.reference.objectId, fieldClasses: {},
            ...(owners[0] ? { ownerPrincipalId: owners[0].id } : {}), ...(departmentId ? { departmentId } : {}), ...(subject.orderId ? { orderId: subject.orderId } : {}) };
        };
        const descriptor = descriptorFor(resource);
        // Associations constrain an already authorized root; they cannot substitute for root access.
        let readableFieldClasses = [...resolveObjectAccess(current.snapshot.records, saved.actor, descriptor, 'read', this.now())].sort();
        let customerFields: ReadonlySet<FieldClass> | undefined;
        if (['contact', 'opportunity', 'order', 'quote_version', 'contract'].includes(reference.objectType)) {
          if (!('customerRelations' in resource)) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
          const relations = resource.customerRelations;
          if (!sameEnterpriseObject(relations.currentRootReference, reference)) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
          if (saved.request.operation === 'readSnapshot' && body.consistency === 'current' && sha256(relations.currentRootReference) !== sha256(reference)) {
            throw new EnterpriseError('SOURCE_VERSION_CONFLICT', 409);
          }
          if (relations.currentRootReference.sourceVersion === reference.sourceVersion && sha256(relations.currentRootReference) !== sha256(reference)) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
          const { currentCustomer, historicalCustomer } = relations;
          const sameCustomer = sameEnterpriseObject(currentCustomer.reference, historicalCustomer.reference);
          if (sameCustomer && sha256(currentCustomer) !== sha256(historicalCustomer)) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
          const authorizeCustomer = (customer: EnterpriseContractTypes['EnterpriseProviderCustomerResourceDescriptor']): ReadonlySet<FieldClass> => {
            const related = customer.reference;
            if (related.provider !== reference.provider || related.tenantId !== reference.tenantId || related.workspaceId !== reference.workspaceId
              || related.objectType !== 'customer' || customer.orderId !== null) {
              throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
            }
            if (!current.binding.bindings.some(entry => entry.provider === related.provider && entry.objectType === 'customer' && entry.supportedPorts.includes('readSnapshot'))) {
              throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
            }
            return resolveObjectAccess(current.snapshot.records, saved.actor, descriptorFor(customer), 'read', this.now());
          };
          const currentFields = authorizeCustomer(currentCustomer), historicalFields = sameCustomer ? currentFields : authorizeCustomer(historicalCustomer);
          const sharedCustomerFields = new Set([...currentFields].filter(field => historicalFields.has(field)));
          customerFields = sharedCustomerFields;
          readableFieldClasses = readableFieldClasses.filter(field => sharedCustomerFields.has(field));
        }
        if (['payment_schedule', 'receipt', 'refund', 'adjustment', 'expense'].includes(reference.objectType)) {
          if (!('orderRelations' in resource) || !sameEnterpriseObject(resource.orderRelations.currentRootReference, reference)) {
            throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
          }
          if (saved.request.operation === 'readSnapshot' && body.consistency === 'current'
            && sha256(resource.orderRelations.currentRootReference) !== sha256(reference)) throw new EnterpriseError('SOURCE_VERSION_CONFLICT', 409);
          const { currentOrder, historicalOrder } = resource.orderRelations;
          for (const order of [currentOrder, historicalOrder]) {
            const related = order.reference;
            if (related.tenantId !== reference.tenantId || related.workspaceId !== reference.workspaceId || order.orderId !== resource.orderId
              || related.objectId !== resource.orderId || order.departmentId !== null) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
            if (!current.binding.bindings.some(entry => entry.objectType === 'order' && entry.provider === 'sales' && entry.supportedPorts.includes('readSnapshot'))) {
              throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
            }
            const fields = resolveObjectAccess(current.snapshot.records, saved.actor, descriptorFor(order), 'read', this.now());
            readableFieldClasses = readableFieldClasses.filter(field => fields.has(field));
          }
          if (reference.objectType === 'expense') {
            if (!('projectReference' in resource) || resource.projectReference.tenantId !== reference.tenantId || resource.projectReference.workspaceId !== reference.workspaceId) {
              throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
            }
            const { records } = current.snapshot, projectRef = resource.projectReference;
            const currentProject = executionBusinessObject(records, projectRef, false);
            const historicalProject = businessObjectAtVersion(enterpriseBusinessFacts(records, projectRef.tenantId, projectRef.workspaceId), projectRef);
            const source = (value: unknown) => parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference: value, consistency: 'current' }).reference;
            if (!sameEnterpriseObject(source(currentProject.value.order), currentOrder.reference)
              || sha256(source(historicalProject.value.order)) !== sha256(historicalOrder.reference)) throw new EnterpriseError('EXPENSE_PROJECT_SCOPE_MISMATCH', 409);
            const projectAccess = (object: typeof currentProject) => resolveObjectAccess(records, saved.actor, businessAccessDescriptor(object), 'read', this.now());
            if ([projectAccess(currentProject), projectAccess(historicalProject)].some(fields => !fields.has('public') || !fields.has('cost'))) {
              throw new EnterpriseError('FIELD_ACCESS_DENIED');
            }
          }
        }
        let writableFieldClasses: FieldClass[] = [];
        try { writableFieldClasses = [...resolveObjectAccess(current.snapshot.records, saved.actor, descriptor, 'write', this.now())].sort(); }
        catch (error) { if (!(error instanceof EnterpriseError) || error.code !== 'OBJECT_ACCESS_DENIED') throw error; }
        const relatedFields = customerFields;
        if (relatedFields) writableFieldClasses = writableFieldClasses.filter(field => relatedFields.has(field));
        if (saved.request.operation === 'prepareAction' && !writableFieldClasses.length) throw new EnterpriseError('OBJECT_ACCESS_DENIED');
        if (saved.request.operation === 'executeAction' && (!readableFieldClasses.includes('public') || !writableFieldClasses.includes('public'))) {
          throw new EnterpriseError('OBJECT_ACCESS_DENIED');
        }
        if (saved.request.operation === 'getReceipt' && !readableFieldClasses.includes('public')) throw new EnterpriseError('OBJECT_ACCESS_DENIED');
        return parseEnterpriseContract('EnterpriseProviderResourceAccess', { readableFieldClasses, writableFieldClasses });
      };
      const result = check(); tx.beforeCommit!(() => { if (sha256(check()) !== sha256(result)) throw new EnterpriseError('FEDERATION_CONTEXT_CHANGED', 409); });
      if (saved.request.operation === 'prepareAction') {
        const current: PreparationResource = { id: saved.id, tenantId: saved.tenantId, streamVersion: 1, authorizationRevision: saved.claims.authorizationRevision,
          requestDigest: saved.claims.requestDigest, resource, access: result };
        const previous = tx.getProjection<PreparationResource>(preparationResourceNamespace, current.id);
        if (previous && sha256(previous) !== sha256(current)) throw new EnterpriseError('FEDERATION_RESOURCE_MISMATCH', 409);
        if (!previous) {
          tx.putProjection(preparationResourceNamespace, current.id, current);
          appendKernelEvent(tx, { tenantId: current.tenantId, aggregateType: preparationResourceNamespace, aggregateId: current.id, expectedStreamVersion: 0,
            type: 'federation.preparation_resource_checked', actorId: saved.actor.principalId, generation: 0, correlationId: current.id, publicPayload: {} });
        }
      }
      return result;
    });
  }
}
