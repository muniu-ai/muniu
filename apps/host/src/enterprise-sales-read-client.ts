// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { canonicalJson, computeActionIntentDigest, ENTERPRISE_SALES_HTTP_OPERATIONS, ENTERPRISE_SALES_PREPARATION_HTTP_OPERATION, ENTERPRISE_SALES_EXECUTION_HTTP_OPERATIONS, parseEnterpriseContract, type ActionIntent, type EnterpriseContractTypes, type EnterpriseProviderObjectReference } from '@mn/contracts';
import { EnterpriseError, type EnterpriseActor } from '@mn/enterprise-services';
import type { ExternalReadBoundary } from '@mn/kernel';
import type { EnterpriseProviderRequestRegistry, SalesExecutionLease, SalesFollowupReceiptScope } from './enterprise-provider-request-registry.js';

const salesTransportOperations = [...ENTERPRISE_SALES_HTTP_OPERATIONS, ENTERPRISE_SALES_PREPARATION_HTTP_OPERATION, ...ENTERPRISE_SALES_EXECUTION_HTTP_OPERATIONS] as const;
type Operation = typeof salesTransportOperations[number]['providerOperation'];
type Result<O extends Operation> = EnterpriseContractTypes[Extract<typeof salesTransportOperations[number], { providerOperation: O }>['response']];
type QuotePackagePreparation = Extract<EnterpriseContractTypes['EnterpriseProviderActionPreparation'], { action: 'issue_quote_package' }>;
type LeasedRead = Omit<ExternalReadBoundary, 'occurredAt'>;
type TransportAuthority = { readonly kind: 'interactive'; readonly actor: EnterpriseActor }
  | { readonly kind: 'leased_read'; readonly boundary: LeasedRead }
  | { readonly kind: 'leased_execution'; readonly tenantId: string; readonly lease: SalesExecutionLease }
  | { readonly kind: 'receipt'; readonly scope: SalesFollowupReceiptScope };
export const salesReadableObjectTypes: ReadonlySet<string> = new Set(['customer', 'contact', 'opportunity', 'order', 'service_version', 'quote_version', 'contract', 'payment_schedule', 'receipt', 'refund', 'adjustment', 'expense']);
export interface EnterpriseSalesReadConnection {
  readonly id: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly baseUrl: string;
  readonly allowLoopbackHttp?: boolean;
}

function origin(value: string, allowLoopbackHttp: boolean): string {
  try {
    if (typeof value !== 'string' || value.length > 2048 || value !== value.trim() || /[\u0000-\u0020\u007f]/u.test(value)) throw new Error();
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
    if (url.protocol !== 'https:' && !(allowLoopbackHttp && url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error();
    return url.origin;
  } catch { throw new EnterpriseError('SALES_ADDRESS_INVALID', 503); }
}

/** Transports scoped Sales requests. Each system enforces its own permissions and execution authority. */
export class EnterpriseSalesReadClient {
  private readonly registry: EnterpriseProviderRequestRegistry;
  private readonly connection: Readonly<EnterpriseSalesReadConnection>;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(options: { registry: EnterpriseProviderRequestRegistry; connection: EnterpriseSalesReadConnection; timeoutMs?: number; maxResponseBytes?: number }) {
    this.registry = options.registry;
    this.connection = Object.freeze(structuredClone(options.connection));
    this.endpoint = origin(this.connection.baseUrl, this.connection.allowLoopbackHttp === true);
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.maxResponseBytes = options.maxResponseBytes ?? 1024 * 1024;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 30000
      || !Number.isSafeInteger(this.maxResponseBytes) || this.maxResponseBytes < 1 || this.maxResponseBytes > 8 * 1024 * 1024) throw new EnterpriseError('SALES_READ_LIMIT_INVALID', 503);
  }
  get connectionId(): string { return this.connection.id; }

  /** Used by the trusted Host composition root before advertising this connection. */
  assertScope(tenantId: string, workspaceId: string): void {
    if (tenantId !== this.connection.tenantId || workspaceId !== this.connection.workspaceId) throw new EnterpriseError('PROVIDER_CONTEXT_MISMATCH');
    this.assertEndpoint();
  }

  private assertEndpoint(): void {
    const peer = this.registry.options.connectionFor(this.connection.id, this.connection.workspaceId);
    if (!peer?.enabled || !peer.endpoint || peer.id !== this.connection.id || peer.tenantId !== this.connection.tenantId || peer.workspaceId !== this.connection.workspaceId) {
      throw new EnterpriseError('FEDERATION_CONNECTION_UNAVAILABLE', 503);
    }
    if (origin(peer.endpoint, this.connection.allowLoopbackHttp === true) !== this.endpoint) throw new EnterpriseError('FEDERATION_CONTEXT_CHANGED', 409);
  }

  private assertReference(reference: EnterpriseProviderObjectReference): void {
    if (!('provider' in reference) || reference.provider !== 'sales' || reference.tenantId !== this.connection.tenantId || reference.workspaceId !== this.connection.workspaceId
      || !salesReadableObjectTypes.has(reference.objectType)) throw new EnterpriseError('SALES_RESPONSE_SCOPE_MISMATCH', 409);
  }

  private validateResponse<O extends Operation>(operation: O, input: unknown, raw: unknown): Result<O> {
    const metadata = salesTransportOperations.find(item => item.providerOperation === operation)!;
    try { parseEnterpriseContract(metadata.response, raw); }
    catch { throw new EnterpriseError('SALES_RESPONSE_INVALID', 502); }
    if (operation === 'readSnapshot') {
      const value = parseEnterpriseContract('EnterpriseProviderSnapshot', raw);
      this.assertReference(value.objectRef);
      const request = parseEnterpriseContract('EnterpriseProviderSnapshotRequest', input);
      const reference = 'consistency' in request ? request.reference : request;
      if (canonicalJson(value.objectRef) !== canonicalJson(reference)) throw new EnterpriseError('SALES_RESPONSE_REFERENCE_MISMATCH', 409);
    } else if (operation === 'listChanges') {
      const value = parseEnterpriseContract('EnterpriseProviderChanges', raw);
      for (const change of value.changes) this.assertReference(change.snapshot.objectRef);
    } else if (operation === 'prepareAction') {
      const prepared = parseEnterpriseContract('EnterpriseProviderPreparedAction', raw), requested = parseEnterpriseContract('EnterpriseProviderActionPreparation', input);
      if (canonicalJson(prepared.target) !== canonicalJson(requested.target) || prepared.expiresAt !== requested.expiresAt) {
        throw new EnterpriseError('SALES_PREPARATION_RESPONSE_MISMATCH', 409);
      }
      const now = this.registry.options.now?.() ?? new Date().toISOString();
      if (Date.parse(prepared.expiresAt) <= Date.parse(now)) throw new EnterpriseError('ACTION_EXPIRED', 409);
    } else if (operation === 'executeAction' || operation === 'getReceipt') {
      const receipt = parseEnterpriseContract('ActionReceipt', raw);
      const intent = operation === 'executeAction' ? parseEnterpriseContract('ActionIntent', input) : undefined;
      const operationKey = intent?.operationKey ?? parseEnterpriseContract('EnterpriseProviderReceiptQuery', input).operationKey;
      if (receipt.provider !== 'sales' || receipt.tenantId !== this.connection.tenantId || receipt.workspaceId !== this.connection.workspaceId
        || receipt.operationKey !== operationKey || receipt.status === 'succeeded' && receipt.evidenceRefs.some(reference => reference.tenantId !== receipt.tenantId
          || reference.workspaceId !== receipt.workspaceId)) throw new EnterpriseError('SALES_RECEIPT_SCOPE_MISMATCH', 409);
      if (intent && receipt.actionDigest !== computeActionIntentDigest(intent)) throw new EnterpriseError('SALES_RECEIPT_ACTION_MISMATCH', 409);
    } else if (operation === 'readPackage') {
      const content = parseEnterpriseContract('EnterpriseProviderPackageContent', raw);
      this.assertReference(content.source);
      if (content.source.objectType !== 'quote_version' || content.reference !== parseEnterpriseContract('EnterpriseProviderContentQuery', input).reference) {
        throw new EnterpriseError('SALES_RESPONSE_REFERENCE_MISMATCH', 409);
      }
    } else if (operation === 'readProjectExpenses') {
      const snapshot = parseEnterpriseContract('EnterpriseSalesProjectExpenseSnapshot', raw);
      const requested = parseEnterpriseContract('EnterpriseSalesProjectExpenseQuery', input);
      this.assertReference(snapshot.orderReference);
      if (canonicalJson(snapshot.projectReference) !== canonicalJson(requested.projectReference)
        || canonicalJson(snapshot.orderReference) !== canonicalJson(requested.orderReference)) throw new EnterpriseError('SALES_RESPONSE_REFERENCE_MISMATCH', 409);
      const ids = new Set<string>();
      let total = 0n;
      for (const { reference, amountCents } of snapshot.expenses) {
        this.assertReference(reference);
        if (ids.has(reference.objectId)) throw new EnterpriseError('SALES_RESPONSE_INVALID', 502);
        ids.add(reference.objectId);
        total += BigInt(amountCents);
      }
      if (total !== BigInt(snapshot.totalCents) || ids.size + snapshot.draftCount > 100) throw new EnterpriseError('SALES_RESPONSE_INVALID', 502);
    } else if (operation === 'readOrderBalance') {
      const balance = parseEnterpriseContract('EnterpriseSalesOrderBalance', raw);
      const requested = parseEnterpriseContract('EnterpriseSalesOrderBalanceQuery', input);
      this.assertReference(balance.reference);
      if (canonicalJson(balance.reference) !== canonicalJson(requested.reference) || balance.asOfDate !== requested.asOfDate
        || balance.values.orderId !== balance.reference.objectId) throw new EnterpriseError('SALES_RESPONSE_REFERENCE_MISMATCH', 409);
    } else {
      const content = parseEnterpriseContract('EnterpriseProviderContentView', raw);
      this.assertReference(content.reference);
      if (content.reference.objectType === 'order') {
        try { parseEnterpriseContract('EnterpriseSalesOrderDeliveryScope', content.values); }
        catch { throw new EnterpriseError('SALES_RESPONSE_INVALID', 502); }
      }
    }
    return raw as Result<O>;
  }

  private async send<O extends Operation>(authority: TransportAuthority, operation: O, input: unknown, callerSignal?: AbortSignal, idempotencyKey?: string): Promise<Result<O>> {
    if (callerSignal?.aborted) throw new EnterpriseError('SALES_READ_CANCELLED', 409);
    const authorizedTenantId = authority.kind === 'interactive' ? authority.actor.tenantId : authority.kind === 'leased_read'
      ? authority.boundary.tenantId : authority.kind === 'receipt' ? authority.scope.tenantId : authority.tenantId;
    if (authorizedTenantId !== this.connection.tenantId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    if (authority.kind === 'interactive' && ['executeAction', 'getReceipt'].includes(operation)
      || authority.kind === 'leased_read' && operation !== 'listChanges'
      || authority.kind === 'leased_execution' && operation !== 'executeAction'
      || authority.kind === 'receipt' && operation !== 'getReceipt') throw new EnterpriseError('FEDERATION_REQUEST_MISMATCH', 409);
    const metadata = salesTransportOperations.find(item => item.providerOperation === operation)!;
    let request: EnterpriseContractTypes['EnterpriseProviderTransportRequest'];
    try { request = parseEnterpriseContract(metadata.body, structuredClone({ workspaceId: this.connection.workspaceId, connectionId: this.connection.id, operation, body: input,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }) })); }
    catch { throw new EnterpriseError('INVALID_BODY', 400); }
    if (request.operation === 'readSnapshot') {
      const reference = 'consistency' in request.body ? request.body.reference : request.body;
      if (!('provider' in reference)) throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
      if (reference.provider !== 'sales' || reference.tenantId !== authorizedTenantId || reference.workspaceId !== this.connection.workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
      if (!salesReadableObjectTypes.has(reference.objectType)) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    } else if (request.operation === 'prepareAction') {
      const { target, tenantId, workspaceId, action } = request.body;
      if (tenantId !== authorizedTenantId || workspaceId !== this.connection.workspaceId || target.tenantId !== tenantId || target.workspaceId !== workspaceId) {
        throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
      }
      const expected = action === 'issue_quote_package' ? ['quote_version'] : ['customer', 'opportunity'];
      if (!('provider' in target) || target.provider !== 'sales' || !expected.includes(target.objectType)) {
        throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
      }
    } else if (request.operation === 'executeAction') {
      if (request.body.tenantId !== authorizedTenantId || request.body.workspaceId !== this.connection.workspaceId
        || request.body.target.tenantId !== authorizedTenantId || request.body.target.workspaceId !== this.connection.workspaceId) {
        throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
      }
      if (request.idempotencyKey !== request.body.operationKey) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
    } else if (authority.kind === 'receipt' && authority.scope.workspaceId !== this.connection.workspaceId) {
      throw new EnterpriseError('OBJECT_SCOPE_MISMATCH');
    }
    this.assertEndpoint();
    const controller = new AbortController();
    let abortError: EnterpriseError | undefined;
    const stop = (code: 'SALES_READ_TIMEOUT' | 'SALES_READ_CANCELLED') => {
      if (!abortError) { abortError = new EnterpriseError(code, code === 'SALES_READ_TIMEOUT' ? 504 : 409); controller.abort(); }
    };
    const onCancel = () => stop('SALES_READ_CANCELLED');
    callerSignal?.addEventListener('abort', onCancel, { once: true });
    const timer = setTimeout(() => stop('SALES_READ_TIMEOUT'), this.timeoutMs);
    const aborted = new Promise<never>((_resolve, reject) => controller.signal.addEventListener('abort', () => reject(abortError), { once: true }));
    void aborted.catch(() => {});
    let response: Response | undefined;
    try {
      if (callerSignal?.aborted) stop('SALES_READ_CANCELLED');
      if (abortError) throw abortError;
      const issue = authority.kind === 'interactive' ? this.registry.issueInteractive(authority.actor, request, controller.signal)
        : authority.kind === 'leased_read' ? this.registry.issueLeasedSalesRead(authority.boundary, request, controller.signal)
          : authority.kind === 'leased_execution' ? this.registry.issueLeasedSalesExecution(authority.lease, request, controller.signal)
            : this.registry.issueSalesFollowupReceipt(authority.scope, request, controller.signal);
      const issued = await Promise.race([issue, aborted]);
      this.assertEndpoint();
      if (abortError) throw abortError;
      const path = metadata.path.replace('{connectionId}', encodeURIComponent(this.connection.id));
      response = await Promise.race([fetch(new URL(path, this.endpoint), { method: metadata.method.toUpperCase(), redirect: 'manual', credentials: 'omit',
        headers: { authorization: 'Bearer ' + issued.token, 'content-type': 'application/json', accept: 'application/json',
          ...(request.operation === 'prepareAction' || request.operation === 'executeAction' ? { 'idempotency-key': request.idempotencyKey } : {}) },
        body: JSON.stringify(request), signal: controller.signal }), aborted]);
      if (response.status >= 300 && response.status < 400 || response.redirected) throw new EnterpriseError('SALES_REDIRECT_REJECTED', 502);
      const body = await this.readBody(response, aborted, operation === 'readPackage' ? 12 * 1024 * 1024 : this.maxResponseBytes);
      const preparedAction = request.operation === 'prepareAction' && response.status === 200 ? this.validateResponse('prepareAction', request.body, body) : undefined;
      const inspected = await Promise.race([this.registry.inspectCurrent(issued.token, request, { preparedAction, signal: controller.signal }), aborted]);
      this.assertEndpoint();
      if (abortError) throw abortError;
      if (response.status !== 200) {
        let error: EnterpriseContractTypes['EnterpriseApiError'];
        try { error = parseEnterpriseContract('EnterpriseApiError', body); }
        catch { throw new EnterpriseError('SALES_RESPONSE_INVALID', 502); }
        if (operation === 'getReceipt' && response.status === 404 && error.code === 'PROVIDER_RECEIPT_UNAVAILABLE') {
          throw new EnterpriseError('ACTION_RECEIPT_PENDING', 409);
        }
        const code = operation === 'prepareAction' ? 'SALES_PREPARATION_REJECTED' : operation === 'executeAction' ? 'SALES_EXECUTION_REJECTED'
          : operation === 'getReceipt' ? 'SALES_RECEIPT_REJECTED' : 'SALES_READ_REJECTED';
        throw new EnterpriseError(code, response.status >= 400 && response.status <= 599 ? response.status : 502);
      }
      const parsed = preparedAction ? preparedAction as Result<O> : this.validateResponse(operation, request.body, body);
      if (operation === 'readPackage') {
        const content = parsed as EnterpriseContractTypes['EnterpriseProviderPackageContent'], scope = inspected.quotePackage;
        if (!scope || content.official !== scope.official || content.mediaType !== scope.document.mediaType || content.digest !== scope.document.digest
          || canonicalJson(content.source) !== canonicalJson(scope.target)) throw new EnterpriseError('SALES_RESPONSE_REFERENCE_MISMATCH', 409);
        const bytes = Buffer.from(content.bytesBase64, 'base64');
        if (bytes.length !== scope.document.byteLength || bytes.toString('base64') !== content.bytesBase64
          || createHash('sha256').update(bytes).digest('hex') !== content.digest) throw new EnterpriseError('SALES_RESPONSE_INVALID', 502);
      }
      return parsed;
    } catch (error) {
      if (abortError) throw abortError;
      if (error instanceof EnterpriseError) throw error;
      throw new EnterpriseError('SALES_TRANSPORT_UNAVAILABLE', 503);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCancel);
      controller.abort();
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
    }
  }

  private async readBody(response: Response, aborted: Promise<never>, maxBytes: number): Promise<unknown> {
    const declared = response.headers.get('content-length');
    if (declared !== null && (!/^\d{1,20}$/u.test(declared) || Number(declared) > maxBytes)) throw new EnterpriseError('SALES_RESPONSE_TOO_LARGE', 502);
    if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' || !response.body) throw new EnterpriseError('SALES_RESPONSE_INVALID', 502);
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) throw new EnterpriseError('SALES_RESPONSE_TOO_LARGE', 502);
        chunks.push(value);
      }
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total))) as unknown; }
      catch { throw new EnterpriseError('SALES_RESPONSE_INVALID', 502); }
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    } finally { reader.releaseLock(); }
  }

  readSnapshot(actor: EnterpriseActor, reference: EnterpriseProviderObjectReference, signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseProviderSnapshot']> {
    return this.send({ kind: 'interactive', actor }, 'readSnapshot', reference, signal);
  }
  async readCurrentOrder(actor: EnterpriseActor, reference: EnterpriseContractTypes['EnterpriseProviderCurrentOrderQuery']['reference'], signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseSalesOrderDeliveryScope']> {
    const snapshot = await this.send({ kind: 'interactive', actor }, 'readSnapshot', { reference, consistency: 'current' }, signal);
    const content = await this.send({ kind: 'interactive', actor }, 'readContent', { reference: snapshot.protectedContentRef }, signal);
    if (canonicalJson(content.reference) !== canonicalJson(reference)) throw new EnterpriseError('SALES_RESPONSE_REFERENCE_MISMATCH', 409);
    return parseEnterpriseContract('EnterpriseSalesOrderDeliveryScope', content.values);
  }
  async readCurrentFinancial(actor: EnterpriseActor, reference: EnterpriseContractTypes['EnterpriseProviderCurrentFinancialQuery']['reference'],
    signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseProviderContentView']> {
    const snapshot = await this.send({ kind: 'interactive', actor }, 'readSnapshot', { reference, consistency: 'current' }, signal);
    const content = await this.send({ kind: 'interactive', actor }, 'readContent', { reference: snapshot.protectedContentRef }, signal);
    if (canonicalJson(content.reference) !== canonicalJson(reference)) throw new EnterpriseError('SALES_RESPONSE_REFERENCE_MISMATCH', 409);
    return content;
  }
  listChanges(actor: EnterpriseActor, cursor: string | null, signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseProviderChanges']> {
    return this.send({ kind: 'interactive', actor }, 'listChanges', { cursor }, signal);
  }
  listLeasedChanges(boundary: LeasedRead, cursor: string | null, signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseProviderChanges']> {
    return this.send({ kind: 'leased_read', boundary }, 'listChanges', { cursor }, signal);
  }
  readContent(actor: EnterpriseActor, reference: string, signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseProviderContentView']> {
    return this.send({ kind: 'interactive', actor }, 'readContent', { reference }, signal);
  }
  readQuotePackage(actor: EnterpriseActor, reference: string, signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseProviderPackageContent']> {
    return this.send({ kind: 'interactive', actor }, 'readPackage', { reference }, signal);
  }
  readProjectExpenses(actor: EnterpriseActor, input: EnterpriseContractTypes['EnterpriseSalesProjectExpenseQuery'],
    signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseSalesProjectExpenseSnapshot']> {
    return this.send({ kind: 'interactive', actor }, 'readProjectExpenses', input, signal);
  }
  readOrderBalance(actor: EnterpriseActor, input: EnterpriseContractTypes['EnterpriseSalesOrderBalanceQuery'],
    signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseSalesOrderBalance']> {
    return this.send({ kind: 'interactive', actor }, 'readOrderBalance', input, signal);
  }
  async issueExpenseProjectGrant(actor: EnterpriseActor, body: EnterpriseContractTypes['EnterpriseExpenseProjectCheck']): Promise<EnterpriseContractTypes['EnterpriseExpenseProjectGrant']> {
    this.assertScope(actor.tenantId, body.projectReference.workspaceId);
    const request = parseEnterpriseContract('EnterpriseProviderTransportRequest', { workspaceId: this.connection.workspaceId,
      connectionId: this.connection.id, operation: 'checkExpenseProject', body });
    return this.issueProjectGrant(actor, request);
  }
  async issueOrderCancellationGrant(actor: EnterpriseActor, body: EnterpriseContractTypes['EnterpriseSalesOrderCancellationCheck']): Promise<EnterpriseContractTypes['EnterpriseExpenseProjectGrant']> {
    this.assertScope(actor.tenantId, body.changeReference.workspaceId);
    const request = parseEnterpriseContract('EnterpriseProviderTransportRequest', { workspaceId: this.connection.workspaceId,
      connectionId: this.connection.id, operation: 'checkOrderCancellation', body });
    return this.issueProjectGrant(actor, request);
  }
  async issueOrderAdditionGrant(actor: EnterpriseActor, body: EnterpriseContractTypes['EnterpriseSalesOrderAdditionCheck']): Promise<EnterpriseContractTypes['EnterpriseExpenseProjectGrant']> {
    this.assertScope(actor.tenantId, body.changeReference.workspaceId);
    const request = parseEnterpriseContract('EnterpriseProviderTransportRequest', { workspaceId: this.connection.workspaceId,
      connectionId: this.connection.id, operation: 'checkOrderAddition', body });
    return this.issueProjectGrant(actor, request);
  }
  private async issueProjectGrant(actor: EnterpriseActor, request: EnterpriseContractTypes['EnterpriseProviderTransportRequest']) {
    const { token, expiresAt } = await this.registry.issueInteractive(actor, request);
    const projectGrant = Buffer.from(JSON.stringify({ token, request })).toString('base64url');
    if (projectGrant.length > 16384) throw new EnterpriseError('FEDERATION_REQUEST_TOO_LARGE', 413);
    return { projectGrant, expiresAt };
  }
  async prepareFollowup(actor: EnterpriseActor, preparation: EnterpriseContractTypes['EnterpriseProviderActionPreparation'], idempotencyKey: string,
    signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseProviderPreparedAction']> {
    if (preparation?.action === 'issue_quote_package') throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    return this.prepareAction(actor, preparation, idempotencyKey, signal);
  }
  async prepareQuotePackage(actor: EnterpriseActor, preparation: QuotePackagePreparation, idempotencyKey: string,
    signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseProviderPreparedAction']> {
    if (preparation?.action !== 'issue_quote_package') throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    return this.prepareAction(actor, preparation, idempotencyKey, signal);
  }
  private prepareAction(actor: EnterpriseActor, preparation: EnterpriseContractTypes['EnterpriseProviderActionPreparation'], idempotencyKey: string,
    signal?: AbortSignal): Promise<EnterpriseContractTypes['EnterpriseProviderPreparedAction']> {
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200) throw new EnterpriseError('IDEMPOTENCY_KEY_REQUIRED', 400);
    return this.send({ kind: 'interactive', actor }, 'prepareAction', preparation, signal, idempotencyKey);
  }
  executeLeasedAction(intent: ActionIntent, lease: SalesExecutionLease, signal?: AbortSignal): Promise<EnterpriseContractTypes['ActionReceipt']> {
    return this.send({ kind: 'leased_execution', tenantId: intent.tenantId, lease }, 'executeAction', intent, signal, intent.operationKey);
  }
  readFollowupReceipt(scope: SalesFollowupReceiptScope, operationKey: string, signal?: AbortSignal): Promise<EnterpriseContractTypes['ActionReceipt']> {
    return this.send({ kind: 'receipt', scope }, 'getReceipt', { operationKey }, signal);
  }
}
