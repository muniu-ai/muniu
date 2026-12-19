// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { canonicalJson, sameEnterpriseObject, parseEnterpriseContract, type BusinessObjectRef, type EvidenceRef, type EnterpriseContractTypes, type JsonObject, type JsonValue } from '@mn/contracts';
import { BUSINESS_FIELD_CLASSES, BusinessDomainError, businessDigest, businessObjectKey, decideBusinessCommand, reduceBusinessEvents,
  orderFinancials, projectProgress, projectCosts, type BusinessCommand, type BusinessCommandContext, type BusinessEvent, type BusinessObject, type BusinessObjectType, type BusinessState } from '@mn/plugin-business';
import { EnterpriseError, opaqueHash, reduceAccessEvents, reduceIdentityEvents, requireActor, resolveObjectAccess, assertBusinessDecisionAccess,
  type EnterpriseActor, type EnterpriseRecord, type EnterpriseRepository, type FieldClass, type ObjectAccessDescriptor } from '@mn/enterprise-services';
import { executionConfiguration, executionPermissionDigest } from './enterprise-execution-config.js';
import type { EnterpriseEventRepository } from './enterprise-event-repository.js';
type ObjectView = EnterpriseContractTypes['EnterpriseBusinessObjectView'];
type EvidenceInput = EnterpriseContractTypes['EnterpriseBusinessEvidenceCreate'];
type StoredEvidence = EnterpriseContractTypes['EnterpriseBusinessEvidenceView'] & { readonly withdrawnAt?: string };
type SalesOrderReference = EnterpriseContractTypes['EnterpriseProviderCurrentOrderQuery']['reference'];
type SalesPaymentReference = EnterpriseContractTypes['EnterpriseSalesPaymentReference'];
type SalesAdjustmentReference = EnterpriseContractTypes['EnterpriseSalesAdjustmentReference'];
type SalesExpenseQuery = EnterpriseContractTypes['EnterpriseSalesProjectExpenseQuery'];
type SalesExpensePreview = EnterpriseContractTypes['EnterpriseSalesProjectExpensePreview'];
type SalesEvidenceAuthority = { readonly digest: string; readonly order: SalesOrderReference; readonly kind: 'delivery' | 'project_cost' };
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
const key = (workspaceId: string, id: string) => canonicalJson([workspaceId, id]);
const personFields: Readonly<Record<string, readonly string[]>> = {
  operating_objective: ['responsiblePrincipalId'], delivery_version: ['receivedBy'], customer_acceptance: ['confirmedByPrincipalId'],
  change_request: ['commercialPreparedByPrincipalId', 'projectConfirmedBy'],
};
function facts(records: readonly EnterpriseRecord[], tenantId: string, workspaceId: string): BusinessEvent[] {
  return records.filter(record => record.type.startsWith('enterprise.business.') && record.payload.fact).flatMap(record => {
    const fact = record.payload.fact as unknown as BusinessEvent;
    if (fact.tenantId !== tenantId || record.type !== `enterprise.business.${fact.type}` || record.aggregateType !== `enterprise.business.${fact.objectType}`
      || record.aggregateId !== key(fact.workspaceId, fact.objectId) || record.actorId !== fact.actorId || record.expectedStreamVersion !== fact.expectedStreamVersion)
      throw new EnterpriseError('BUSINESS_EVENT_HISTORY_INVALID', 503);
    return fact.workspaceId === workspaceId ? [fact] : [];
  });
}
const salesFulfillmentTypes = new Set(['project', 'milestone', 'delivery_version', 'customer_acceptance']);
const salesChangeRequest = (kind: unknown) => kind === 'sales_payment_schedule' || kind === 'sales_order_revision' || kind === 'sales_order_cancellation';
export function businessObjectAtVersion(events: readonly BusinessEvent[], reference: BusinessObjectRef): BusinessObject {
  const history = events.filter(event => event.objectType === reference.objectType && event.objectId === reference.objectId && event.expectedStreamVersion < reference.streamVersion);
  const object = reduceBusinessEvents(history).objects.get(businessObjectKey(reference.objectType, reference.objectId));
  if (!object) throw new EnterpriseError('OBJECT_NOT_FOUND', 404);
  if (canonicalJson(object.reference) !== canonicalJson(reference)) throw new EnterpriseError('BUSINESS_REFERENCE_INVALID', 503);
  return object;
}
function descriptor(object: BusinessObject): ObjectAccessDescriptor {
  const fieldClasses = BUSINESS_FIELD_CLASSES[object.reference.objectType as BusinessObjectType];
  if (!fieldClasses) throw new EnterpriseError('BUSINESS_OBJECT_TYPE_UNSUPPORTED', 404);
  return { ...object.reference, fieldClasses,
    ...(typeof object.value.ownerPrincipalId === 'string' ? { ownerPrincipalId: object.value.ownerPrincipalId } : {}),
    ...(typeof object.value.departmentId === 'string' ? { departmentId: object.value.departmentId } : {}),
    ...(object.reference.objectType === 'order' ? { orderId: object.reference.objectId } : object.value.order ? {orderId:(object.value.order as unknown as BusinessObjectRef).objectId} : {}),
    ...(object.reference.objectType === 'project' ? { projectId: object.reference.objectId } : object.value.project ? {projectId:(object.value.project as unknown as BusinessObjectRef).objectId} : {}),
  };
}
function evidenceRecords(records: readonly EnterpriseRecord[], workspaceId: string): Map<string, StoredEvidence> {
  const result = new Map<string, StoredEvidence>();
  for (const record of records) {
    if (record.type === 'enterprise.business_evidence.recorded') {
      const value = record.payload.value as unknown as StoredEvidence;
      if (value.reference.workspaceId === workspaceId) result.set(value.reference.id, value);
    } else if (record.type === 'enterprise.business_evidence.withdrawn') {
      const id = String(record.payload.id), current = result.get(id);
      if (!current) continue;
      if (current.streamVersion !== record.expectedStreamVersion) throw new EnterpriseError('BUSINESS_EVENT_HISTORY_INVALID', 503);
      result.set(id, { ...current, streamVersion: current.streamVersion + 1, withdrawnAt: record.occurredAt });
    }
  }
  return result;
}
/** Derived review fields retain the current permissions of every underlying business fact. */
export function assertBusinessSourceClosure(records: readonly EnterpriseRecord[], actor: EnterpriseActor, object: BusinessObject, fields: readonly string[], now: string): void {
  if (object.reference.objectType !== 'business_review' || object.value.purpose !== 'operating_review') return;
  const state = reduceBusinessEvents(facts(records, actor.tenantId, object.reference.workspaceId));
  for (const [sources, metrics, classification] of [['sourceRefs', 'deliveryMetrics', 'public'], ['financialSources', 'financialMetrics', 'price'], ['costSources', 'costMetrics', 'cost']] as const) {
    if (!fields.some(field => field === sources || field === metrics || (classification === 'price' && field === 'objectiveResult'))) continue;
    for (const reference of object.value[sources] as unknown as readonly BusinessObjectRef[] ?? []) {
      const original = state.objects.get(businessObjectKey(reference.objectType, reference.objectId));
      if (!original) throw new EnterpriseError('OBJECT_NOT_FOUND', 404);
      const mapping = descriptor(original), allowed = resolveObjectAccess(records, actor, mapping, 'read', now);
      for (const field of Object.keys(original.value)) if ((mapping.fieldClasses[field] === 'public' || mapping.fieldClasses[field] === classification || (classification === 'cost' && mapping.fieldClasses[field] === 'price')) && !allowed.has(mapping.fieldClasses[field]!)) throw new EnterpriseError('FIELD_ACCESS_DENIED');
    }
  }
}
export class EnterpriseBusinessService {
  private readonly now: () => string;
  constructor(readonly options: { repository: EnterpriseRepository; now?: () => string;
    readCurrentSalesOrder?: (actor: EnterpriseActor, workspaceId: string, reference: SalesOrderReference) => Promise<EnterpriseContractTypes['EnterpriseSalesOrderDeliveryScope']>;
    readCurrentSalesFinancial?: (actor: EnterpriseActor, workspaceId: string, reference: EnterpriseContractTypes['EnterpriseProviderCurrentFinancialQuery']['reference']) => Promise<EnterpriseContractTypes['EnterpriseProviderContentView']>;
    readSalesProjectExpensePreview?: (actor: EnterpriseActor, workspaceId: string, query: SalesExpenseQuery) => Promise<SalesExpensePreview>;
    readSalesOrderBalance?: (actor: EnterpriseActor, workspaceId: string, query: EnterpriseContractTypes['EnterpriseSalesOrderBalanceQuery']) => Promise<EnterpriseContractTypes['EnterpriseSalesOrderBalance']>;
  }) { this.now = options.now ?? (() => new Date().toISOString()); }
  private bound(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, mode: 'builtin' | 'sales' = 'builtin'): void {
    const identity = reduceIdentityEvents(records); requireActor(identity, actor, false, this.now());
    const workspace = identity.workspaces.get(workspaceId);
    if (!workspace) throw new EnterpriseError('WORKSPACE_NOT_FOUND', 404);
    if (workspace.mode !== mode) throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
  }
  private salesAuthority(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string): string {
    this.bound(records, actor, workspaceId, 'sales');
    const binding = executionConfiguration(records, workspaceId).binding;
    if (!binding || binding.mode !== 'sales') throw new EnterpriseError('PROVIDER_BINDING_REQUIRED', 409);
    if (!binding.bindings.some(entry => entry.objectType === 'order' && entry.provider === 'sales' && entry.supportedPorts.includes('readSnapshot'))
      || !binding.bindings.some(entry => entry.objectType === 'project' && entry.provider === 'builtin')) throw new EnterpriseError('PROVIDER_CAPABILITY_UNAVAILABLE', 409);
    const access = reduceAccessEvents(records), active = [...access.roles.values(), ...access.grants.values()]
      .filter(grant => grant.workspaceId === workspaceId && grant.principalId === actor.principalId && !grant.revokedAt && Date.parse(grant.expiresAt) > Date.parse(this.now())).map(grant => grant.id).sort();
    return businessDigest({ binding, permission: executionPermissionDigest(records, actor.principalId, workspaceId), active,
      members: [...access.identity.members.values()].sort((left, right) => left.id.localeCompare(right.id)),
      departments: [...access.departments.values()].filter(value => value.workspaceId === workspaceId).sort((left, right) => left.id.localeCompare(right.id)) });
  }
  private assertSalesAuthority(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, expected: string): void {
    if (this.salesAuthority(records, actor, workspaceId) !== expected) throw new EnterpriseError('FEDERATION_CONTEXT_CHANGED', 409);
  }
  private async salesCostPreview(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, project: BusinessObject): Promise<SalesExpensePreview> {
    this.allow(records, actor, project, 'read', ['order', 'costReportId']);
    const read = this.options.readSalesProjectExpensePreview;
    if (!read) throw new EnterpriseError('SALES_COST_SNAPSHOT_REQUIRED', 503);
    const query = parseEnterpriseContract('EnterpriseSalesProjectExpenseQuery', { projectReference: project.reference, orderReference: project.value.order });
    return read(actor, workspaceId, query);
  }
  private object(state: BusinessState, type: string, id: string): BusinessObject {
    const object = state.objects.get(businessObjectKey(type, id));
    if (!object) throw new EnterpriseError('OBJECT_NOT_FOUND', 404); return object;
  }
  private currentSalesOrder(state: BusinessState, object: BusinessObject): SalesOrderReference {
    const readOrder = (value: unknown) => parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference: value, consistency: 'current' }).reference;
    const original = readOrder(object.value.order);
    const project = object.reference.objectType === 'project' ? object
      : this.object(state, 'project', parseEnterpriseContract('BusinessObjectRef', object.value.project).objectId);
    const latest = readOrder(project.value.order);
    if (!sameEnterpriseObject(original, latest)) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH', 403);
    if (project.value.status === 'scope_pending' && typeof project.value.changeRequestId === 'string') {
      const change = this.object(state, 'change_request', project.value.changeRequestId);
      if (change.value.kind === 'sales_order_cancellation' && change.value.status === 'awaiting_project_confirmation') {
        const observed = readOrder(change.value.observedOrder);
        if (!sameEnterpriseObject(observed, latest)) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH', 403);
        return observed;
      }
    }
    return latest;
  }
  private allow(records: readonly EnterpriseRecord[], actor: EnterpriseActor, object: BusinessObject, operation: 'read' | 'write' | 'business_approve', fields: readonly string[], preparedBy?: string): void {
    const desc = descriptor(object), now = this.now();
    const classes = resolveObjectAccess(records, actor, desc, operation, now);
    if (fields.some(field => !Object.hasOwn(desc.fieldClasses, field) || !classes.has(desc.fieldClasses[field]!))) throw new EnterpriseError('FIELD_ACCESS_DENIED');
    if (operation === 'business_approve') {
      const readable = resolveObjectAccess(records, actor, desc, 'read', now);
      if (fields.some(field => !readable.has(desc.fieldClasses[field]!))) throw new EnterpriseError('FIELD_ACCESS_DENIED');
      if (preparedBy) assertBusinessDecisionAccess(records, actor, { ...desc, approvalFields: fields }, preparedBy, now);
    }
    if (desc.departmentId) {
      const department = reduceAccessEvents(records).departments.get(desc.departmentId);
      if (!department || department.workspaceId !== desc.workspaceId || department.revokedAt) throw new EnterpriseError('DEPARTMENT_NOT_FOUND', 404);
    }
  }
  private view(records: readonly EnterpriseRecord[], actor: EnterpriseActor, current: BusinessObject, value = current): ObjectView {
    const classes = resolveObjectAccess(records, actor, descriptor(current), 'read', this.now()), fields = descriptor(value).fieldClasses;
    const values = Object.fromEntries(Object.entries(value.value).filter(([field]) => Object.hasOwn(fields, field) && classes.has(fields[field]!)));
    if(value.reference.objectType==='business_review'&&value.value.purpose==='operating_review') {
      const state=reduceBusinessEvents(facts(records,actor.tenantId,value.reference.workspaceId));
      for(const [sources,metrics,classification] of [['sourceRefs','deliveryMetrics','public'],['financialSources','financialMetrics','price'],['costSources','costMetrics','cost']] as const) {
        try {
          for(const ref of value.value[sources] as unknown as readonly BusinessObjectRef[] ?? []) {
            const object=this.object(state,ref.objectType,ref.objectId),mapping=descriptor(object).fieldClasses;
            this.allow(records,actor,object,'read',Object.keys(object.value).filter(field=>mapping[field]==='public'||mapping[field]===classification||classification==='cost'&&mapping[field]==='price'));
          }
        } catch(error) { if(!(error instanceof EnterpriseError)||!['OBJECT_ACCESS_DENIED','FIELD_ACCESS_DENIED'].includes(error.code))throw error;
          delete values[sources];delete values[metrics];if(classification==='price')delete values.objectiveResult;
        }
      }
    }
    return {reference:value.reference,values};
  }
  private assertEvidence(records: readonly EnterpriseRecord[], actor: EnterpriseActor, state: BusinessState, reference: EvidenceRef, subject: BusinessObjectRef): void {
    const proof = evidenceRecords(records, subject.workspaceId).get(reference.id);
    if (!proof || proof.withdrawnAt || canonicalJson(proof.reference) !== canonicalJson(reference)) throw new EnterpriseError('EVIDENCE_REFERENCE_INVALID', 409);
    if (canonicalJson(proof.subject) !== canonicalJson(subject)) throw new EnterpriseError('EVIDENCE_SUBJECT_MISMATCH', 409);
    const current = this.object(state, subject.objectType, subject.objectId);
    const readable = resolveObjectAccess(records, actor, descriptor(current), 'read', this.now());
    if (proof.requiredClasses.some(field => !readable.has(field))) throw new EnterpriseError('FIELD_ACCESS_DENIED');
  }
  private allowEvidence(records: readonly EnterpriseRecord[], actor: EnterpriseActor, subject: BusinessObject): void {
    try { this.allow(records,actor,subject,'write',[]); } catch(error) {
      if(!(error instanceof EnterpriseError)||error.code!=='OBJECT_ACCESS_DENIED') throw error;
      this.allow(records,actor,subject,'business_approve',[]);
    }
  }
  private async salesEvidenceAuthority(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, reference: BusinessObjectRef,
    requiredClasses: readonly FieldClass[]): Promise<SalesEvidenceAuthority> {
    const digest = this.salesAuthority(records, actor, workspaceId);
    const kind = reference.objectType === 'project' && requiredClasses.includes('cost') ? 'project_cost' : 'delivery';
    if (kind === 'delivery' && reference.objectType !== 'customer_acceptance') throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
    const state = reduceBusinessEvents(facts(records, actor.tenantId, workspaceId));
    const subject = this.object(state, reference.objectType, reference.objectId);
    this.allowEvidence(records, actor, subject);
    const order = this.currentSalesOrder(state, subject);
    if (kind === 'delivery') {
      if (subject.value.purpose !== 'delivery') throw new EnterpriseError('ACCEPTANCE_SCOPE_INVALID', 409);
      if (!this.options.readCurrentSalesOrder) throw new EnterpriseError('SALES_CURRENT_ORDER_REQUIRED', 503);
      await this.options.readCurrentSalesOrder(actor, workspaceId, order);
    } else this.allow(records, actor, subject, 'read', ['order', 'costReportId']);
    return { digest, order, kind };
  }
  private assertSalesEvidenceAuthority(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, subject: BusinessObject, authority: SalesEvidenceAuthority): void {
    this.assertSalesAuthority(records, actor, workspaceId, authority.digest);
    const order = this.currentSalesOrder(reduceBusinessEvents(facts(records, actor.tenantId, workspaceId)), subject);
    if ((authority.kind === 'delivery' ? subject.value.purpose !== 'delivery' : subject.reference.objectType !== 'project')
      || canonicalJson(order) !== canonicalJson(authority.order)) throw new EnterpriseError('SOURCE_VERSION_CONFLICT', 409);
    if (authority.kind === 'project_cost') this.allow(records, actor, subject, 'read', ['order', 'costReportId']);
  }
  private record(type: string, aggregateType: string, id: string, version: number, actor: EnterpriseActor, payload: unknown): EnterpriseRecord {
    return { type, aggregateType, aggregateId: id, expectedStreamVersion: version, actorId: actor.principalId, occurredAt: this.now(), payload: json(payload) };
  }
  private commandId(actor: EnterpriseActor, workspaceId: string, idempotencyKey: string): string {
    if (!idempotencyKey.trim() || idempotencyKey.length > 200) throw new EnterpriseError('IDEMPOTENCY_KEY_REQUIRED', 400);
    return opaqueHash(canonicalJson([actor.principalId, workspaceId, idempotencyKey]));
  }
  private decide(records: readonly EnterpriseRecord[], state: BusinessState, actor: EnterpriseActor, actorKind: BusinessCommandContext['actorKind'], workspaceId: string, command: BusinessCommand, salt: string) {
    const context: BusinessCommandContext = { tenantId: actor.tenantId, workspaceId, actorId: actor.principalId, actorKind, now: this.now(), revisionSalt: salt,
      assertCurrent: requirement => this.allow(records, actor, requirement.object, requirement.operation, requirement.fields, requirement.preparedByPrincipalId),
      assertEvidence: (evidence, subject) => this.assertEvidence(records, actor, state, evidence, subject) };
    return decideBusinessCommand(state, command, context);
  }
  private readCurrent<T extends JsonValue>(tenantId: string, project: (records: readonly EnterpriseRecord[]) => T): Promise<T> {
    const repository = this.options.repository as EnterpriseRepository & Partial<Pick<EnterpriseEventRepository, 'readCurrent'>>;
    if (typeof repository.readCurrent !== 'function') throw new EnterpriseError('CONSISTENT_READ_REQUIRED', 503);
    return repository.readCurrent(tenantId, project);
  }
  async capabilities(actor: EnterpriseActor, workspaceId: string, type: string, id: string): Promise<EnterpriseContractTypes['EnterpriseBusinessCapabilities']> {
    if (!Object.hasOwn(BUSINESS_FIELD_CLASSES, type)) throw new EnterpriseError('BUSINESS_OBJECT_TYPE_UNSUPPORTED', 404);
    return this.readCurrent(actor.tenantId, records => this.projectCapabilities(records, actor, workspaceId, type, id));
  }
  private projectCapabilities(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, type: string, id: string): EnterpriseContractTypes['EnterpriseBusinessCapabilities'] {
    this.bound(records, actor, workspaceId);
    const object = this.object(reduceBusinessEvents(facts(records, actor.tenantId, workspaceId)), type, id);
    const visible = this.view(records, actor, object), mapping = descriptor(object);
    const readableClasses = resolveObjectAccess(records, actor, mapping, 'read', this.now());
    const readableFields = Object.entries(mapping.fieldClasses).filter(([field, classification]) => readableClasses.has(classification)
      && (!Object.hasOwn(object.value, field) || Object.hasOwn(visible.values, field))).map(([field]) => field).sort();
    const members = reduceIdentityEvents(records).members;
    const referencedPeople = new Set(['ownerPrincipalId', 'preparedByPrincipalId', ...(personFields[type] ?? [])]
      .map(field => visible.values[field]).filter((value): value is string => typeof value === 'string' && value.length > 0));
    const people = [...referencedPeople].sort().flatMap(principalId => {
      const member = members.get(principalId);
      return member?.tenantId === actor.tenantId ? [{ principalId, displayName: member.displayName }] : [];
    });
    const fields = (operation: 'write' | 'business_approve') => {
      try {
        this.allow(records, actor, object, operation, []);
        const permitted = resolveObjectAccess(records, actor, mapping, operation, this.now());
        const readable = operation === 'business_approve' ? resolveObjectAccess(records, actor, mapping, 'read', this.now()) : undefined;
        return Object.entries(mapping.fieldClasses).filter(([, classification]) => permitted.has(classification) && (!readable || readable.has(classification))).map(([field]) => field).sort();
      } catch (error) {
        if (error instanceof EnterpriseError && ['OBJECT_ACCESS_DENIED', 'FIELD_ACCESS_DENIED', 'DEPARTMENT_NOT_FOUND'].includes(error.code)) return [];
        throw error;
      }
    };
    let canRecordEvidence = false;
    try {
      this.allowEvidence(records, actor, object);
      const readable = resolveObjectAccess(records, actor, mapping, 'read', this.now());
      canRecordEvidence = Object.entries(mapping.fieldClasses).every(([field, classification]) => !Object.hasOwn(object.value, field) || readable.has(classification));
    } catch (error) {
      if (!(error instanceof EnterpriseError) || !['OBJECT_ACCESS_DENIED', 'FIELD_ACCESS_DENIED', 'DEPARTMENT_NOT_FOUND'].includes(error.code)) throw error;
    }
    return { reference: object.reference, readableFields, writableFields: fields('write'), businessApprovalFields: fields('business_approve'), canRecordEvidence, people };
  }
  async checkCommand(actor: EnterpriseActor, workspaceId: string, raw: BusinessCommand): Promise<EnterpriseContractTypes['EnterpriseBusinessCommandCheck']> {
    const command = parseEnterpriseContract('EnterpriseBusinessCommand', raw);
    const records = await this.options.repository.read(actor.tenantId); this.bound(records, actor, workspaceId);
    const state = reduceBusinessEvents(facts(records, actor.tenantId, workspaceId));
    try {
      this.decide(records, state, actor, 'human', workspaceId, command, randomBytes(32).toString('hex'));
      return { allowedNow: true };
    } catch (error) {
      if (error instanceof BusinessDomainError && error.status < 500) return { allowedNow: false, reasonCode: error.code };
      if (error instanceof EnterpriseError && ['OBJECT_ACCESS_DENIED', 'FIELD_ACCESS_DENIED', 'DEPARTMENT_NOT_FOUND', 'SEPARATION_OF_DUTIES_REQUIRED', 'EVIDENCE_REFERENCE_INVALID', 'EVIDENCE_SUBJECT_MISMATCH'].includes(error.code)) return { allowedNow: false, reasonCode: error.code };
      throw error;
    }
  }
  async customerCreationDepartments(actor: EnterpriseActor, workspaceId: string, raw: EnterpriseContractTypes['EnterpriseCustomerCreationQuery']): Promise<EnterpriseContractTypes['EnterpriseCustomerCreationDepartments']> {
    const command = parseEnterpriseContract('EnterpriseCustomerCreationQuery', raw);
    return this.readCurrent(actor.tenantId, records => {
      this.bound(records, actor, workspaceId);
      const state = reduceBusinessEvents(facts(records, actor.tenantId, workspaceId));
      const allowed = (departmentId?: string): boolean => {
        try {
          this.decide(records, state, actor, 'human', workspaceId,
            { ...command, ...(departmentId === undefined ? {} : { departmentId }) }, '0'.repeat(64));
          return true;
        } catch (error) {
          if (error instanceof BusinessDomainError && error.status < 500) return false;
          if (error instanceof EnterpriseError && ['OBJECT_ACCESS_DENIED', 'FIELD_ACCESS_DENIED', 'DEPARTMENT_NOT_FOUND'].includes(error.code)) return false;
          throw error;
        }
      };
      const allowUnassigned = allowed();
      const departments = [...reduceAccessEvents(records).departments.values()]
        .filter(department => department.tenantId === actor.tenantId && department.workspaceId === workspaceId && !department.revokedAt && allowed(department.id))
        .map(department => ({ id: department.id, name: department.name })).sort((a, b) => a.id.localeCompare(b.id));
      return { departments, allowUnassigned };
    });
  }
  private async salesPaymentFacts(actor: EnterpriseActor, workspaceId: string, order: SalesOrderReference, payment: SalesPaymentReference,
    adjustment?: SalesAdjustmentReference): Promise<EnterpriseContractTypes['EnterpriseSalesPaymentChangeFacts']> {
    const read = this.options.readCurrentSalesFinancial;
    if (!read) throw new EnterpriseError('SALES_CURRENT_PAYMENT_REQUIRED', 503);
    const checked = async (reference: SalesPaymentReference | SalesAdjustmentReference) => {
      const view = await read(actor, workspaceId, reference), orderRef = view.values.orderReference as JsonObject | undefined;
      if (canonicalJson(view.reference) !== canonicalJson(reference) || view.values.status !== 'confirmed' || orderRef?.id !== order.objectId
        || String(orderRef.streamVersion) !== order.sourceVersion || view.values.currentOrderSourceVersion !== order.sourceVersion) {
        throw new EnterpriseError('SALES_PAYMENT_SCOPE_MISMATCH', 409);
      }
      return view.values;
    };
    const current = await checked(payment);
    let priorPaymentVersion: string | undefined;
    if (adjustment) {
      const revised = await checked(adjustment), previous = revised.scheduleReference as JsonObject | undefined;
      if (revised.kind !== 'schedule_revision' || current.scheduleRevisionId !== adjustment.objectId || previous?.id !== payment.objectId
        || !Number.isSafeInteger(previous.streamVersion) || revised.proposedAmountCents !== current.amountCents || revised.proposedDueDate !== current.dueDate) {
        throw new EnterpriseError('SALES_PAYMENT_REVISION_MISMATCH', 409);
      }
      priorPaymentVersion = String(previous.streamVersion);
    }
    return parseEnterpriseContract('EnterpriseSalesPaymentChangeFacts', { order, payment, amountCents: current.amountCents, dueDate: current.dueDate,
      ...(adjustment && priorPaymentVersion ? { adjustment, priorPaymentVersion } : {}) });
  }
  async execute(input: { actor: EnterpriseActor; actorKind: 'human' | 'agent' | 'service'; workspaceId: string; idempotencyKey: string; command: BusinessCommand }): Promise<ObjectView> {
    const actor = structuredClone(input.actor), { actorKind, workspaceId } = input;
    const command = parseEnterpriseContract('EnterpriseBusinessCommand', input.command);
    const id = this.commandId(actor, workspaceId, input.idempotencyKey), requestDigest = businessDigest([command, actorKind]), salt = randomBytes(32).toString('hex');
    let salesAuthority: string | undefined, verifiedDeliveryScope: BusinessCommandContext['verifiedDeliveryScope'];
    let verifiedSalesPayment: EnterpriseContractTypes['EnterpriseSalesPaymentChangeFacts'] | undefined;
    let verifiedSalesCosts: SalesExpensePreview | undefined;
    let verifiedSalesReview: BusinessCommandContext['verifiedSalesReview'];
    let verifiedSalesObjective: BusinessCommandContext['verifiedSalesObjective'];
    let salesOrder: SalesOrderReference | undefined;
    if (command.type === 'metric.publish') {
      const before = await this.options.repository.read(actor.tenantId);
      if (reduceIdentityEvents(before).workspaces.get(workspaceId)?.mode === 'sales')
        salesAuthority = this.salesAuthority(before, actor, workspaceId);
    } else if (command.type === 'objective.create_from_sales') {
      const before = await this.options.repository.read(actor.tenantId);
      salesAuthority = this.salesAuthority(before, actor, workspaceId);
      const state = reduceBusinessEvents(facts(before, actor.tenantId, workspaceId));
      const project = this.object(state, 'project', command.project.objectId);
      this.allow(before, actor, project, 'read', ['order', 'scopeLines']);
      if (!before.some(record => record.type === 'enterprise.business.command_recorded' && record.aggregateId === id)) {
        if (canonicalJson(project.reference) !== canonicalJson(command.project) || canonicalJson(project.value.order) !== canonicalJson(command.order))
          throw new EnterpriseError('SALES_REVIEW_SCOPE_MISMATCH', 409);
        const metric = this.object(state, 'metric_definition', command.metric.objectId);
        this.allow(before, actor, metric, 'read', ['metric', 'algorithmVersion']);
        if (canonicalJson(metric.reference) !== canonicalJson(command.metric)) throw new EnterpriseError('SOURCE_VERSION_CONFLICT', 409);
        if (!this.options.readSalesOrderBalance) throw new EnterpriseError('SALES_CURRENT_BALANCE_REQUIRED', 503);
        const order = parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference: command.order, consistency: 'current' }).reference;
        const balance = await this.options.readSalesOrderBalance(actor, workspaceId, { reference: order, asOfDate: command.periodEnd });
        const costsVerified = metric.value.metric === 'confirmed_cost';
        if (costsVerified) await this.salesCostPreview(before, actor, workspaceId, project);
        verifiedSalesObjective = { balance, costsVerified };
      }
    } else if (command.type === 'project.create_from_sales') {
      if (!this.options.readCurrentSalesOrder) throw new EnterpriseError('SALES_CURRENT_ORDER_REQUIRED', 503);
      const before = await this.options.repository.read(actor.tenantId);
      salesAuthority = this.salesAuthority(before, actor, workspaceId);
      if (command.order.tenantId !== actor.tenantId || command.order.workspaceId !== workspaceId) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH', 403);
      this.allow(before, actor, { reference: { tenantId: actor.tenantId, workspaceId, objectType: 'project', objectId: command.id, streamVersion: 1, digest: '0'.repeat(64) },
        value: { ownerPrincipalId: actor.principalId, order: json(command.order) } }, 'write', ['order', 'title', 'scopeLines']);
      salesOrder = command.order;
    } else if (command.type === 'business_review.snapshot_from_sales') {
      const before = await this.options.repository.read(actor.tenantId);
      salesAuthority = this.salesAuthority(before, actor, workspaceId);
      const state = reduceBusinessEvents(facts(before, actor.tenantId, workspaceId));
      const project = this.object(state, 'project', command.project.objectId);
      this.allow(before, actor, project, 'read', ['order', 'scopeLines']);
      if (!before.some(record => record.type === 'enterprise.business.command_recorded' && record.aggregateId === id)) {
        if (canonicalJson(project.reference) !== canonicalJson(command.project) || canonicalJson(project.value.order) !== canonicalJson(command.order))
          throw new EnterpriseError('SALES_REVIEW_SCOPE_MISMATCH', 409);
        if (!this.options.readSalesOrderBalance) throw new EnterpriseError('SALES_CURRENT_BALANCE_REQUIRED', 503);
        const order = parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference: command.order, consistency: 'current' }).reference;
        const prior = new Date(command.periodStart + 'T00:00:00.000Z');
        prior.setUTCDate(prior.getUTCDate() - 1);
        const closing = await this.options.readSalesOrderBalance(actor, workspaceId, { reference: order, asOfDate: command.periodEnd });
        const opening = await this.options.readSalesOrderBalance(actor, workspaceId, { reference: order, asOfDate: prior.toISOString().slice(0, 10) });
        const costs = command.includeCosts ? await this.salesCostPreview(before, actor, workspaceId, project) : undefined;
        const summary = costs ? parseEnterpriseContract('EnterpriseProjectCosts', await this.salesCostSummary(before, actor, workspaceId, project.reference.objectId)) : undefined;
        const closingNow = await this.options.readSalesOrderBalance(actor, workspaceId, { reference: order, asOfDate: command.periodEnd });
        const openingNow = await this.options.readSalesOrderBalance(actor, workspaceId, { reference: order, asOfDate: prior.toISOString().slice(0, 10) });
        if (canonicalJson(closingNow) !== canonicalJson(closing) || canonicalJson(openingNow) !== canonicalJson(opening)) {
          throw new EnterpriseError('SALES_REVIEW_FACTS_CHANGED', 409);
        }
        if (costs && canonicalJson(await this.salesCostPreview(before, actor, workspaceId, project)) !== canonicalJson(costs)) {
          throw new EnterpriseError('SALES_REVIEW_FACTS_CHANGED', 409);
        }
        verifiedSalesReview = { closing, opening, ...(costs && summary ? { costs: { ...costs, summary: summary.values } } : {}) };
      }
    } else if (command.type === 'project.costs.confirm_from_sales') {
      const before = await this.options.repository.read(actor.tenantId);
      salesAuthority = this.salesAuthority(before, actor, workspaceId);
      const project = this.object(reduceBusinessEvents(facts(before, actor.tenantId, workspaceId)), 'project', command.id);
      this.allow(before, actor, project, 'business_approve', ['scopeLines', 'costReportId']);
      if (!before.some(record => record.type === 'enterprise.business.command_recorded' && record.aggregateId === id)) {
        if (project.reference.streamVersion !== command.expectedStreamVersion) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        verifiedSalesCosts = await this.salesCostPreview(before, actor, workspaceId, project);
      }
    } else if (command.type === 'change_request.prepare_sales_order' || command.type === 'change_request.prepare_sales_cancellation') {
      const before = await this.options.repository.read(actor.tenantId);
      salesAuthority = this.salesAuthority(before, actor, workspaceId);
      const project = this.object(reduceBusinessEvents(facts(before, actor.tenantId, workspaceId)), 'project', command.project.objectId);
      this.allow(before, actor, project, 'write', ['order', 'scopeLines']);
      if (!before.some(record => record.type === 'enterprise.business.command_recorded' && record.aggregateId === id)) {
        if (canonicalJson(project.reference) !== canonicalJson(command.project)) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        salesOrder = parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference: project.value.order, consistency: 'current' }).reference;
      }
    } else if (command.type === 'change_request.observe_sales_order_addition' || command.type === 'change_request.confirm_sales_order_addition') {
      const before = await this.options.repository.read(actor.tenantId);
      salesAuthority = this.salesAuthority(before, actor, workspaceId);
      const change = this.object(reduceBusinessEvents(facts(before, actor.tenantId, workspaceId)), 'change_request', command.id);
      this.allow(before, actor, change, 'write', ['status', 'observedOrder']);
      if (change.value.kind !== 'sales_order_revision') throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
      if (!before.some(record => record.type === 'enterprise.business.command_recorded' && record.aggregateId === id)) {
        const currentOrder = (reference: unknown) => parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference, consistency: 'current' }).reference;
        const original = currentOrder(change.value.order);
        const reference = command.type === 'change_request.observe_sales_order_addition' ? command.order : change.value.observedOrder;
        if (!reference) throw new EnterpriseError('BUSINESS_STATE_CONFLICT', 409);
        salesOrder = currentOrder(reference);
        if (sameEnterpriseObject(original, salesOrder)) throw new EnterpriseError('SALES_ORDER_ADDITION_MISMATCH', 409);
        if (!this.options.readCurrentSalesOrder) throw new EnterpriseError('SALES_CURRENT_ORDER_REQUIRED', 503);
        await this.options.readCurrentSalesOrder(actor, workspaceId, original);
      }
    } else if (command.type === 'change_request.observe_sales_cancellation') {
      const before = await this.options.repository.read(actor.tenantId);
      salesAuthority = this.salesAuthority(before, actor, workspaceId);
      const change = this.object(reduceBusinessEvents(facts(before, actor.tenantId, workspaceId)), 'change_request', command.id);
      this.allow(before, actor, change, 'write', ['observedOrder', 'status']);
      if (change.value.kind !== 'sales_order_cancellation') throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
      const original = parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference: change.value.order, consistency: 'current' }).reference;
      if (!sameEnterpriseObject(original, command.order)) throw new EnterpriseError('OBJECT_SCOPE_MISMATCH', 403);
      salesOrder = command.order;
    } else if (command.type === 'change_request.prepare_from_sales' || command.type === 'change_request.observe_sales') {
      const before = await this.options.repository.read(actor.tenantId), state = reduceBusinessEvents(facts(before, actor.tenantId, workspaceId));
      salesAuthority = this.salesAuthority(before, actor, workspaceId);
      let projectRef: BusinessObjectRef;
      if (command.type === 'change_request.prepare_from_sales') projectRef = command.project;
      else {
        const change = this.object(state, 'change_request', command.id);
        this.allow(before, actor, change, 'write', ['status']);
        const baseline = parseEnterpriseContract('EnterpriseSalesPaymentReference', change.value.payment);
        const nextVersion = Number(command.payment.sourceVersion), originalVersion = Number(baseline.sourceVersion);
        if (baseline.objectId !== command.payment.objectId || !Number.isSafeInteger(originalVersion) || !Number.isSafeInteger(nextVersion)
          || nextVersion <= originalVersion) throw new EnterpriseError('SALES_PAYMENT_REVISION_MISMATCH', 409);
        projectRef = parseEnterpriseContract('BusinessObjectRef', change.value.project);
      }
      const project = this.object(state, 'project', projectRef.objectId);
      this.allow(before, actor, project, 'write', ['scopeLines']);
      if (command.type === 'change_request.prepare_from_sales' && canonicalJson(project.reference) !== canonicalJson(projectRef)) {
        throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
      }
      const order = parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference: project.value.order, consistency: 'current' }).reference;
      verifiedSalesPayment = await this.salesPaymentFacts(actor, workspaceId, order, command.payment, command.type === 'change_request.observe_sales' ? command.adjustment : undefined);
    } else if (command.type === 'change_request.project_confirm' || command.type === 'change_request.cancel') {
      const before = await this.options.repository.read(actor.tenantId);
      if (reduceIdentityEvents(before).workspaces.get(workspaceId)?.mode === 'sales') {
        salesAuthority = this.salesAuthority(before, actor, workspaceId);
        const change = this.object(reduceBusinessEvents(facts(before, actor.tenantId, workspaceId)), 'change_request', command.id);
        if (!salesChangeRequest(change.value.kind) || command.type === 'change_request.project_confirm' && change.value.kind === 'sales_order_revision') {
          throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
        }
        this.allow(before, actor, change, 'write', ['status']);
        if (command.type === 'change_request.project_confirm') {
          const reference = change.value.kind === 'sales_order_cancellation' ? change.value.observedOrder : change.value.order;
          if (!reference) throw new EnterpriseError('BUSINESS_STATE_CONFLICT', 409);
          salesOrder = parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference, consistency: 'current' }).reference;
        }
      }
    } else if (command.type === 'milestone.create' || command.type === 'delivery.report' || command.type === 'delivery.receive'
      || command.type === 'acceptance.prepare' || command.type === 'acceptance.confirm') {
      const before = await this.options.repository.read(actor.tenantId);
      if (reduceIdentityEvents(before).workspaces.get(workspaceId)?.mode === 'sales') {
        salesAuthority = this.salesAuthority(before, actor, workspaceId);
        const state = reduceBusinessEvents(facts(before, actor.tenantId, workspaceId));
        const supplied = command.type === 'milestone.create' ? command.project : command.type === 'delivery.report' ? command.milestone
          : command.type === 'acceptance.prepare' ? command.delivery : undefined;
        const localType = command.type === 'milestone.create' ? 'project' : command.type === 'delivery.report' ? 'milestone'
          : command.type === 'acceptance.confirm' ? 'customer_acceptance' : 'delivery_version';
        const subject = this.object(state, localType, supplied?.objectId ?? command.id);
        if (command.type === 'acceptance.confirm' && subject.value.purpose !== 'delivery') throw new EnterpriseError('ACCEPTANCE_SCOPE_INVALID', 409);
        this.allow(before, actor, subject, command.type === 'acceptance.confirm' ? 'business_approve' : command.type === 'acceptance.prepare' ? 'read' : 'write',
          localType === 'project' ? ['scopeLines'] : localType === 'milestone' ? ['lines'] : localType === 'delivery_version' ? ['lines', 'summary'] : ['delivery', 'lines']);
        if (supplied && canonicalJson(subject.reference) !== canonicalJson(supplied)) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        salesOrder = this.currentSalesOrder(state, subject);
      }
    }
    if (salesOrder) {
      if (!this.options.readCurrentSalesOrder) throw new EnterpriseError('SALES_CURRENT_ORDER_REQUIRED', 503);
      const scope = parseEnterpriseContract('EnterpriseSalesOrderDeliveryScope', await this.options.readCurrentSalesOrder(actor, workspaceId, salesOrder));
      verifiedDeliveryScope = { order: salesOrder, scope };
    }
    const bound = (records: readonly EnterpriseRecord[]) => salesAuthority === undefined ? this.bound(records, actor, workspaceId) : this.assertSalesAuthority(records, actor, workspaceId, salesAuthority);
    try {
      const reference = await this.options.repository.transact(actor.tenantId, records => {
        bound(records);
        const history = facts(records, actor.tenantId, workspaceId), state = reduceBusinessEvents(history);
        const prior = records.find(record => record.type === 'enterprise.business.command_recorded' && record.aggregateId === id);
        if (prior) {
          if (prior.payload.requestDigest !== requestDigest) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
          const ref = prior.payload.reference as unknown as BusinessObjectRef;
          const current = this.object(state, ref.objectType, ref.objectId);
          const formal = ['quote.approve','quote.record_acceptance','contract.activate','order.activate','acceptance.confirm','payment_schedule.confirm','receipt.confirm','refund.confirm','adjustment.confirm','expense.confirm','project.costs.confirm','project.costs.confirm_from_sales','change_request.approve'].includes(command.type);
          this.allow(records, actor, current, formal ? 'business_approve' : 'write', command.type === 'project.costs.confirm_from_sales' ? ['scopeLines', 'costReportId'] : []);
          return { events: [], value: ref };
        }
        const decide = () => {
          const context: BusinessCommandContext = { tenantId: actor.tenantId, workspaceId, actorId: actor.principalId, actorKind, now: this.now(), revisionSalt: salt,
            ...(verifiedDeliveryScope ? { verifiedDeliveryScope } : {}),
            ...(verifiedSalesPayment ? { verifiedSalesPayment } : {}),
            ...(verifiedSalesCosts ? { verifiedSalesCosts } : {}),
            ...(verifiedSalesReview ? { verifiedSalesReview } : {}),
            ...(verifiedSalesObjective ? { verifiedSalesObjective } : {}),
            assertCurrent: requirement => this.allow(records, actor, requirement.object, requirement.operation, requirement.fields, requirement.preparedByPrincipalId),
            assertEvidence: (evidence, subject) => this.assertEvidence(records, actor, state, evidence, subject) };
          return decideBusinessCommand(state, command, context);
        };
        const change = decide(), updated = reduceBusinessEvents([...history, ...change.events]).objects.get(change.primaryObjectKey)!;
        const events = change.events.map(fact => this.record(`enterprise.business.${fact.type}`, `enterprise.business.${fact.objectType}`,
          key(workspaceId, fact.objectId), fact.expectedStreamVersion, actor, { fact }));
        events.push(this.record('enterprise.business.command_recorded', 'enterprise.business.command', id, 0, actor, { requestDigest, reference: updated.reference }));
        return { events, value: updated.reference, assertBeforeCommit: () => { bound(records); decide(); } };
      });
      // A recorded review still needs the current Sales balance and expense grants on every read.
      if (salesAuthority !== undefined && command.type !== 'project.costs.confirm_from_sales')
        return this.get(actor, workspaceId, reference.objectType, reference.objectId, reference.streamVersion);
      const records = await this.options.repository.read(actor.tenantId); bound(records);
      const history = facts(records, actor.tenantId, workspaceId), state = reduceBusinessEvents(history);
      return this.view(records, actor, this.object(state, reference.objectType, reference.objectId), businessObjectAtVersion(history, reference));
    } catch (error) { if (error instanceof BusinessDomainError) throw new EnterpriseError(error.code, error.status); throw error; }
  }
  private async readVerifiedSalesObject(actor: EnterpriseActor, workspaceId: string, records: readonly EnterpriseRecord[], objectType: string, objectId: string,
    render: (currentRecords: readonly EnterpriseRecord[], current: BusinessObject, history: readonly BusinessEvent[], state: BusinessState) => JsonObject): Promise<JsonObject> {
    if (!this.options.readCurrentSalesOrder) throw new EnterpriseError('SALES_CURRENT_ORDER_REQUIRED', 503);
    const authority = this.salesAuthority(records, actor, workspaceId);
    const initialState = reduceBusinessEvents(facts(records, actor.tenantId, workspaceId));
    const original = this.object(initialState, objectType, objectId);
    this.allow(records, actor, original, 'read', ['order', objectType === 'project' ? 'scopeLines' : 'lines']);
    const order = this.currentSalesOrder(initialState, original);
    await this.options.readCurrentSalesOrder(actor, workspaceId, order);
    const repository = this.options.repository as EnterpriseRepository & Partial<Pick<EnterpriseEventRepository, 'readCurrent'>>;
    if (typeof repository.readCurrent !== 'function') throw new EnterpriseError('CONSISTENT_READ_REQUIRED', 503);
    return repository.readCurrent(actor.tenantId, currentRecords => {
      this.assertSalesAuthority(currentRecords, actor, workspaceId, authority);
      const history = facts(currentRecords, actor.tenantId, workspaceId), state = reduceBusinessEvents(history), current = this.object(state, objectType, objectId);
      if (canonicalJson(current.reference) !== canonicalJson(original.reference)
        || canonicalJson(this.currentSalesOrder(state, current)) !== canonicalJson(order)) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
      return render(currentRecords, current, history, state);
    });
  }
  async get(actor: EnterpriseActor, workspaceId: string, type: string, id: string, version?: number): Promise<ObjectView> {
    const records = await this.options.repository.read(actor.tenantId);
    const sales = reduceIdentityEvents(records).workspaces.get(workspaceId)?.mode === 'sales';
    if (sales && type === 'metric_definition') {
      this.salesAuthority(records, actor, workspaceId);
      const metric = this.object(reduceBusinessEvents(facts(records, actor.tenantId, workspaceId)), type, id);
      this.allow(records, actor, metric, 'read', ['metric', 'algorithmVersion']);
      if (version !== undefined && version !== 1) throw new EnterpriseError('OBJECT_VERSION_NOT_FOUND', 404);
      return this.view(records, actor, metric);
    }
    if (sales && (type === 'business_review' || type === 'operating_objective')) {
      const authority = this.salesAuthority(records, actor, workspaceId);
      const initial = reduceBusinessEvents(facts(records, actor.tenantId, workspaceId));
      const review = this.object(initial, type, id);
      if (type === 'business_review' && (review.value.purpose !== 'operating_review' || review.value.algorithmVersion !== 'sales-balances-v1'))
        throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
      const costTarget = Object.hasOwn(review.value, 'costTargetMinor');
      this.allow(records, actor, review, 'read', ['order', type === 'business_review' ? 'financialMetrics' : costTarget ? 'costTargetMinor' : 'targetMinor']);
      if (type === 'operating_objective') {
        const metric = parseEnterpriseContract('BusinessObjectRef', review.value.metric);
        this.allow(records, actor, this.object(initial, 'metric_definition', metric.objectId), 'read', ['metric', 'algorithmVersion']);
      }
      const order = parseEnterpriseContract('EnterpriseProviderCurrentOrderQuery', { reference: review.value.order, consistency: 'current' }).reference;
      if (!this.options.readSalesOrderBalance) throw new EnterpriseError('SALES_CURRENT_BALANCE_REQUIRED', 503);
      await this.options.readSalesOrderBalance(actor, workspaceId, { reference: order, asOfDate: String(review.value.periodEnd) });
      if (review.value.costMetrics || costTarget) {
        const project = this.object(initial, 'project', parseEnterpriseContract('BusinessObjectRef', review.value.project).objectId);
        await this.salesCostPreview(records, actor, workspaceId, project);
      }
      const repository = this.options.repository as EnterpriseRepository & Partial<Pick<EnterpriseEventRepository, 'readCurrent'>>;
      if (typeof repository.readCurrent !== 'function') throw new EnterpriseError('CONSISTENT_READ_REQUIRED', 503);
      const value = await repository.readCurrent(actor.tenantId, currentRecords => {
        this.assertSalesAuthority(currentRecords, actor, workspaceId, authority);
        const history = facts(currentRecords, actor.tenantId, workspaceId), current = this.object(reduceBusinessEvents(history), type, id);
        if (canonicalJson(current.reference) !== canonicalJson(review.reference)) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        if (version !== undefined && version !== 1) throw new EnterpriseError('OBJECT_VERSION_NOT_FOUND', 404);
        return json(this.view(currentRecords, actor, current));
      });
      return parseEnterpriseContract('EnterpriseBusinessObjectView', value);
    }
    if (sales && type !== 'change_request') {
      if (!salesFulfillmentTypes.has(type)) throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
      const view = await this.readVerifiedSalesObject(actor, workspaceId, records, type, id, (currentRecords, current, history) => {
        if (version === undefined) return json(this.view(currentRecords, actor, current));
        if (!Number.isSafeInteger(version) || version < 1 || version > current.reference.streamVersion) throw new EnterpriseError('OBJECT_VERSION_NOT_FOUND', 404);
        const old = this.object(reduceBusinessEvents(history.filter(event => event.objectType === type && event.objectId === id && event.expectedStreamVersion < version)), type, id);
        return json(this.view(currentRecords, actor, current, old));
      });
      return parseEnterpriseContract('EnterpriseBusinessObjectView', view);
    }
    if (sales) this.salesAuthority(records, actor, workspaceId);
    else this.bound(records, actor, workspaceId);
    const history = facts(records, actor.tenantId, workspaceId), object = this.object(reduceBusinessEvents(history), type, id);
    if (sales && !salesChangeRequest(object.value.kind)) throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
    if (version === undefined) return this.view(records, actor, object);
    if (!Number.isSafeInteger(version) || version < 1 || version > object.reference.streamVersion) throw new EnterpriseError('OBJECT_VERSION_NOT_FOUND', 404);
    const old = this.object(reduceBusinessEvents(history.filter(event => event.objectType === type && event.objectId === id && event.expectedStreamVersion < version)), type, id);
    return this.view(records, actor, object, old);
  }
  private async salesCostSummary(records: readonly EnterpriseRecord[], actor: EnterpriseActor, workspaceId: string, id: string): Promise<ObjectView> {
    const authority = this.salesAuthority(records, actor, workspaceId);
    const original = this.object(reduceBusinessEvents(facts(records, actor.tenantId, workspaceId)), 'project', id);
    const { snapshot, digest } = await this.salesCostPreview(records, actor, workspaceId, original);
    const repository = this.options.repository as EnterpriseRepository & Partial<Pick<EnterpriseEventRepository, 'readCurrent'>>;
    if (typeof repository.readCurrent !== 'function') throw new EnterpriseError('CONSISTENT_READ_REQUIRED', 503);
    return repository.readCurrent(actor.tenantId, currentRecords => {
      this.assertSalesAuthority(currentRecords, actor, workspaceId, authority);
      const state = reduceBusinessEvents(facts(currentRecords, actor.tenantId, workspaceId)), project = this.object(state, 'project', id);
      if (canonicalJson(project.reference) !== canonicalJson(original.reference)) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
      this.allow(currentRecords, actor, project, 'read', ['order', 'costReportId']);
      const report = state.objects.get(businessObjectKey('business_review', String(project.value.costReportId)));
      const evidence = report?.value.evidence as unknown as EvidenceRef | undefined;
      const proof = evidence && evidenceRecords(currentRecords, workspaceId).get(evidence.id);
      const costsComplete = !!report && report.value.purpose === 'cost_completion' && report.value.snapshotDigest === digest
        && snapshot.draftCount === 0 && !!proof && !proof.withdrawnAt && canonicalJson(proof.reference) === canonicalJson(evidence)
        && canonicalJson(proof.subject) === canonicalJson(report.value.project) && sameEnterpriseObject(proof.subject, project.reference)
        && canonicalJson(report.value.order) === canonicalJson(snapshot.orderReference);
      return { reference: project.reference, values: { costsComplete, confirmedCostMinor: snapshot.totalCents,
        marginMinor: costsComplete ? snapshot.orderTotalCents - snapshot.totalCents : null, marginBasis: 'order_value_minus_confirmed_cost' } };
    });
  }
  async summary(actor:EnterpriseActor,workspaceId:string,kind:'balance'|'progress'|'costs',id:string,asOfDate?:string):Promise<ObjectView> {
    const records=await this.options.repository.read(actor.tenantId);
    const sales = reduceIdentityEvents(records).workspaces.get(workspaceId)?.mode === 'sales';
    if (kind === 'costs' && sales) return this.salesCostSummary(records, actor, workspaceId, id);
    if (kind === 'progress' && sales) {
      const view = await this.readVerifiedSalesObject(actor, workspaceId, records, 'project', id, (currentRecords, current, _history, state) => {
        for (const object of state.objects.values()) {
          if (object !== current && (!['delivery_version', 'customer_acceptance'].includes(object.reference.objectType)
            || (object.value.project as unknown as BusinessObjectRef | undefined)?.objectId !== id)) continue;
          const classes = descriptor(object).fieldClasses;
          this.allow(currentRecords, actor, object, 'read', Object.keys(object.value).filter(field => classes[field] === 'public'));
        }
        try { return json({ reference: current.reference, values: projectProgress(state, id) }); }
        catch (error) { if (error instanceof BusinessDomainError) throw new EnterpriseError(error.code, error.status); throw error; }
      });
      return parseEnterpriseContract('EnterpriseBusinessObjectView', view);
    }
    this.bound(records,actor,workspaceId);
    const state=reduceBusinessEvents(facts(records,actor.tenantId,workspaceId));const object=this.object(state,kind==='balance'?'order':'project',id);
    const types=kind==='balance'?['order','payment_schedule','receipt','refund','adjustment']:kind==='progress'?['project','milestone','delivery_version','customer_acceptance']:['order','project','expense','business_review'];
    const orderId=object.reference.objectType==='order'?id:(object.value.order as unknown as BusinessObjectRef).objectId;
    const scope=[...state.objects.values()].filter(value=>types.includes(value.reference.objectType)&&(value.reference.objectType==='order'?value.reference.objectId===orderId:(value.value.order as unknown as BusinessObjectRef|undefined)?.objectId===orderId));
    for(const value of scope){const classes=descriptor(value).fieldClasses;this.allow(records,actor,value,'read',Object.keys(value.value).filter(field=>classes[field]==='public'||kind==='balance'&&classes[field]==='price'||kind==='costs'&&['price','cost'].includes(classes[field]!)));}
    try {
      const values=kind==='balance'?orderFinancials(state,id,asOfDate!):kind==='progress'?projectProgress(state,id):projectCosts(state,id);
      return {reference:object.reference,values:json(values)};
    } catch(error){if(error instanceof BusinessDomainError)throw new EnterpriseError(error.code,error.status);throw error;}
  }
  async getApproval(actor: EnterpriseActor, workspaceId: string, id: string): Promise<EnterpriseContractTypes['BusinessApproval']> {
    const records = await this.options.repository.read(actor.tenantId), sales = reduceIdentityEvents(records).workspaces.get(workspaceId)?.mode === 'sales';
    this.bound(records, actor, workspaceId, sales ? 'sales' : 'builtin');
    const state = reduceBusinessEvents(facts(records, actor.tenantId, workspaceId)), stored = state.approvals.get(id);
    if (!stored) throw new EnterpriseError('BUSINESS_APPROVAL_NOT_FOUND', 404);
    const approval = parseEnterpriseContract('BusinessApproval', stored);
    const allow = (currentRecords: readonly EnterpriseRecord[], subject: BusinessObject) => {
      const readable = resolveObjectAccess(currentRecords, actor, { ...descriptor(subject), objectType: 'decision_record', objectId: id,
        fieldClasses: Object.fromEntries(Object.keys(approval).map(field => [field, 'public' as const])) }, 'read', this.now());
      if (!readable.has('public')) throw new EnterpriseError('FIELD_ACCESS_DENIED');
    };
    if (sales) {
      if (approval.subjectRef.objectType !== 'customer_acceptance') throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
      const approved = await this.readVerifiedSalesObject(actor, workspaceId, records, 'customer_acceptance', approval.subjectRef.objectId, (currentRecords, subject) => {
        if (subject.value.purpose !== 'delivery') throw new EnterpriseError('ACCEPTANCE_SCOPE_INVALID', 409);
        allow(currentRecords, subject);
        return json(approval);
      });
      return parseEnterpriseContract('BusinessApproval', approved);
    }
    allow(records, this.object(state, approval.subjectRef.objectType, approval.subjectRef.objectId));
    return approval;
  }
  async list(actor: EnterpriseActor, workspaceId: string, type: string): Promise<ObjectView[]> {
    if (!Object.hasOwn(BUSINESS_FIELD_CLASSES, type)) throw new EnterpriseError('BUSINESS_OBJECT_TYPE_UNSUPPORTED', 404);
    const records = await this.options.repository.read(actor.tenantId);
    const sales = reduceIdentityEvents(records).workspaces.get(workspaceId)?.mode === 'sales';
    const authority = sales ? this.salesAuthority(records, actor, workspaceId) : undefined;
    if (!sales) this.bound(records, actor, workspaceId);
    if (sales && !salesFulfillmentTypes.has(type) && !['operating_objective', 'metric_definition', 'business_review'].includes(type))
      throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
    const result: ObjectView[] = [];
    for (const object of reduceBusinessEvents(facts(records, actor.tenantId, workspaceId)).objects.values()) {
      if (object.reference.objectType !== type || sales && type === 'business_review' && object.value.purpose !== 'operating_review') continue;
      try {
        // Sales remains authoritative for order scope, balances and expense access. Never expose a local cache on failure.
        result.push(sales ? await this.get(actor, workspaceId, type, object.reference.objectId) : this.view(records, actor, object));
      } catch (error) {
        if (!(error instanceof EnterpriseError)) throw error;
        // A stale link invalidates this record only. Fail the whole read for transport, session or storage errors.
        if (error.code === 'OBJECT_ACCESS_DENIED') continue;
        if (sales && error.status === 403 && error.code === 'FIELD_ACCESS_DENIED') continue;
        if (sales && error.status === 409 && ['SOURCE_VERSION_CONFLICT', 'EXPENSE_PROJECT_SCOPE_MISMATCH'].includes(error.code)) continue;
        throw error;
      }
    }
    if (authority !== undefined) {
      const latest = await this.options.repository.read(actor.tenantId);
      this.assertSalesAuthority(latest, actor, workspaceId, authority);
      const current = reduceBusinessEvents(facts(latest, actor.tenantId, workspaceId));
      for (const item of result) {
        const object = this.object(current, type, item.reference.objectId);
        if (canonicalJson(object.reference) !== canonicalJson(item.reference)) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
        this.allow(latest, actor, object, 'read', Object.keys(item.values));
      }
    }
    return result.sort((a, b) => a.reference.objectId.localeCompare(b.reference.objectId));
  }
  async recordEvidence(input: EvidenceInput & { actor: EnterpriseActor; actorKind: 'human' | 'agent' | 'service'; workspaceId: string; idempotencyKey: string }): Promise<EvidenceRef> {
    const { actor, workspaceId } = input;
    if (input.actorKind !== 'human') throw new EnterpriseError('HUMAN_CONFIRMATION_REQUIRED');
    const parsed = parseEnterpriseContract('EnterpriseBusinessEvidenceCreate', { subject: input.subject, attestation: input.attestation, additionalFieldClasses: input.additionalFieldClasses });
    const id = this.commandId(actor, workspaceId, input.idempotencyKey), requestDigest = businessDigest(parsed), salt = randomBytes(32).toString('hex');
    let authority: SalesEvidenceAuthority | undefined;
    if (parsed.subject.objectType === 'customer_acceptance' || parsed.subject.objectType === 'project' && parsed.additionalFieldClasses.includes('cost')) {
      const before = await this.options.repository.read(actor.tenantId);
      if (reduceIdentityEvents(before).workspaces.get(workspaceId)?.mode === 'sales') {
        authority = await this.salesEvidenceAuthority(before, actor, workspaceId, parsed.subject, parsed.additionalFieldClasses);
      }
    }
    return this.options.repository.transact(actor.tenantId, records => {
      this.bound(records, actor, workspaceId, authority ? 'sales' : 'builtin');
      const state = reduceBusinessEvents(facts(records, actor.tenantId, workspaceId));
      const subject = this.object(state, parsed.subject.objectType, parsed.subject.objectId);
      const validate = (replay?: StoredEvidence) => {
        if (authority) this.assertSalesEvidenceAuthority(records, actor, workspaceId, subject, authority);
        this.allowEvidence(records, actor, subject);
        if (!replay && canonicalJson(subject.reference) !== canonicalJson(parsed.subject)) throw new EnterpriseError('SOURCE_VERSION_CONFLICT', 409);
        const classes = resolveObjectAccess(records, actor, descriptor(subject), 'read', this.now());
        const required = replay?.requiredClasses ?? [...new Set([...Object.entries(descriptor(subject).fieldClasses).filter(([field]) => Object.hasOwn(subject.value, field)).map(([, classification]) => classification), ...parsed.additionalFieldClasses])];
        if (required.some(field => !classes.has(field))) throw new EnterpriseError('FIELD_ACCESS_DENIED');
        return required;
      };
      const existing = records.find(record => record.type === 'enterprise.business_evidence.recorded' && record.aggregateId === key(workspaceId, id));
      if (existing) {
        if (existing.payload.requestDigest !== requestDigest) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409);
        const current = evidenceRecords(records, workspaceId).get(id)!;
        if (current.withdrawnAt) throw new EnterpriseError('EVIDENCE_WITHDRAWN', 409);
        validate(current);
        return { events: [], value: current.reference };
      }
      const requiredClasses = validate();
      const reference: EvidenceRef = { tenantId: actor.tenantId, workspaceId, id, sourceKind: 'human_decision', sourceVersion: '1',
        digest: businessDigest([parsed, actor.principalId, salt]), permissionRef: `business-evidence:${id}`, protectedContentRef: `enterprise-evidence:${id}`, locator: { paragraph: 'attestation' } };
      const value: StoredEvidence = { reference, subject: parsed.subject, attestation: parsed.attestation, requiredClasses, recordedBy: actor.principalId, recordedAt: this.now(), streamVersion: 1 };
      return { events: [this.record('enterprise.business_evidence.recorded', 'enterprise.business_evidence', key(workspaceId, id), 0, actor,
        { value, requestDigest, revisionSalt: salt })], value: reference, assertBeforeCommit: () => { validate(); } };
    });
  }
  async getEvidence(actor: EnterpriseActor, workspaceId: string, id: string): Promise<EnterpriseContractTypes['EnterpriseBusinessEvidenceView']> {
    const records = await this.options.repository.read(actor.tenantId), sales = reduceIdentityEvents(records).workspaces.get(workspaceId)?.mode === 'sales';
    this.bound(records, actor, workspaceId, sales ? 'sales' : 'builtin');
    const proof = evidenceRecords(records, workspaceId).get(id);
    if (!proof || proof.withdrawnAt) throw new EnterpriseError('EVIDENCE_NOT_FOUND', 404);
    const allow = (records: readonly EnterpriseRecord[], subject: BusinessObject, proof: StoredEvidence) => {
      const classes = resolveObjectAccess(records, actor, descriptor(subject), 'read', this.now());
      if (proof.requiredClasses.some(field => !classes.has(field))) throw new EnterpriseError('FIELD_ACCESS_DENIED');
    };
    if (sales && !(proof.subject.objectType === 'project' && proof.requiredClasses.includes('cost'))) {
      if (proof.subject.objectType !== 'customer_acceptance') throw new EnterpriseError('PROVIDER_NOT_RESPONSIBLE', 409);
      const verified = await this.readVerifiedSalesObject(actor, workspaceId, records, 'customer_acceptance', proof.subject.objectId, (currentRecords, subject) => {
        const current = evidenceRecords(currentRecords, workspaceId).get(id);
        if (!current || current.withdrawnAt) throw new EnterpriseError('EVIDENCE_NOT_FOUND', 404);
        if (subject.value.purpose !== 'delivery') throw new EnterpriseError('ACCEPTANCE_SCOPE_INVALID', 409);
        allow(currentRecords, subject, current);
        return json(current);
      });
      return parseEnterpriseContract('EnterpriseBusinessEvidenceView', verified);
    }
    const subject = this.object(reduceBusinessEvents(facts(records, actor.tenantId, workspaceId)), proof.subject.objectType, proof.subject.objectId);
    allow(records, subject, proof);
    return proof;
  }
  async withdrawEvidence(actor: EnterpriseActor, workspaceId: string, id: string, expectedStreamVersion: number, idempotencyKey: string): Promise<{ id: string; streamVersion: number }> {
    const commandId = this.commandId(actor, workspaceId, idempotencyKey), requestDigest = businessDigest([id, expectedStreamVersion]);
    const before = await this.options.repository.read(actor.tenantId);
    let authority: SalesEvidenceAuthority | undefined;
    if (reduceIdentityEvents(before).workspaces.get(workspaceId)?.mode === 'sales') {
      this.bound(before, actor, workspaceId, 'sales');
      const proof = evidenceRecords(before, workspaceId).get(id);
      if (!proof) throw new EnterpriseError('EVIDENCE_NOT_FOUND', 404);
      authority = await this.salesEvidenceAuthority(before, actor, workspaceId, proof.subject, proof.requiredClasses);
    }
    return this.options.repository.transact(actor.tenantId, records => {
      this.bound(records, actor, workspaceId, authority ? 'sales' : 'builtin');
      const proof = evidenceRecords(records, workspaceId).get(id);
      if (!proof) throw new EnterpriseError('EVIDENCE_NOT_FOUND', 404);
      const subject = this.object(reduceBusinessEvents(facts(records, actor.tenantId, workspaceId)), proof.subject.objectType, proof.subject.objectId);
      const validate = () => {
        if (authority) this.assertSalesEvidenceAuthority(records, actor, workspaceId, subject, authority);
        this.allowEvidence(records, actor, subject);
      };
      validate();
      const prior = records.find(record => record.type === 'enterprise.business_evidence.withdrawal_recorded' && record.aggregateId === commandId);
      if (prior) { if (prior.payload.requestDigest !== requestDigest) throw new EnterpriseError('IDEMPOTENCY_KEY_REUSED', 409); return { events: [], value: prior.payload.result as unknown as { id: string; streamVersion: number } }; }
      if (proof.streamVersion !== expectedStreamVersion) throw new EnterpriseError('STREAM_VERSION_CONFLICT', 409);
      if (proof.withdrawnAt) throw new EnterpriseError('EVIDENCE_WITHDRAWN', 409);
      const result = { id, streamVersion: expectedStreamVersion + 1 };
      return { events: [this.record('enterprise.business_evidence.withdrawn', 'enterprise.business_evidence', key(workspaceId, id), expectedStreamVersion, actor, { id }),
        this.record('enterprise.business_evidence.withdrawal_recorded', 'enterprise.business_evidence.command', commandId, 0, actor, { requestDigest, result })], value: result, assertBeforeCommit: validate };
    });
  }
}

export { facts as enterpriseBusinessFacts, descriptor as businessAccessDescriptor };
