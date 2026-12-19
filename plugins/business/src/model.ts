// SPDX-License-Identifier: Apache-2.0
import type { BusinessObjectRef, EnterpriseContractTypes, EvidenceRef, JsonObject } from '@mn/contracts';
export type BusinessCommand = EnterpriseContractTypes['EnterpriseBusinessCommand'];
export type BusinessObjectType = 'customer' | 'contact' | 'opportunity' | 'followup_task' | 'service_version' | 'quote_version' | 'contract' | 'order' | 'customer_acceptance' | 'project' | 'milestone' | 'delivery_version' | 'payment_schedule' | 'receipt' | 'refund' | 'adjustment' | 'expense' | 'business_review' | 'change_request' | 'metric_definition' | 'operating_objective';
export interface BusinessEvent {
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly objectType: BusinessObjectType | 'business_approval';
    readonly objectId: string;
    readonly expectedStreamVersion: number;
    readonly type: string;
    readonly actorId: string;
    readonly occurredAt: string;
    readonly revisionSalt: string;
    readonly causation?: { readonly operationKey: string; readonly goalId: string };
    readonly payload: JsonObject;
}
export interface BusinessObject {
    readonly reference: BusinessObjectRef;
    readonly value: JsonObject;
}
export interface BusinessState {
    readonly objects: Map<string, BusinessObject>;
    readonly approvals: Map<string, JsonObject>;
}
export interface BusinessPermissionRequirement {
    readonly object: BusinessObject;
    readonly operation: 'read' | 'write' | 'business_approve';
    readonly fields: readonly string[];
    readonly preparedByPrincipalId?: string;
}
export interface BusinessCommandContext {
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly actorId: string;
    readonly actorKind: 'human' | 'agent' | 'service';
    readonly now: string;
    readonly revisionSalt: string;
    readonly assertCurrent: (requirement: BusinessPermissionRequirement) => void;
    readonly assertEvidence: (evidence: EvidenceRef, subject: BusinessObjectRef) => void;
    /** Supplied only by Host after a current Sales read for the same actor and exact external reference. */
    readonly verifiedDeliveryScope?: {
        readonly order: EnterpriseContractTypes['ExternalObjectRef'];
        readonly scope: EnterpriseContractTypes['EnterpriseSalesOrderDeliveryScope'];
    };
    /** Current Sales payment facts verified by Host for this actor; no Native mutation is authorized by these facts. */
    readonly verifiedSalesPayment?: EnterpriseContractTypes['EnterpriseSalesPaymentChangeFacts'];
    /** Complete current expense snapshot and its stable cost-basis digest, verified by Host for this actor. */
    readonly verifiedSalesCosts?: {
        readonly snapshot: EnterpriseContractTypes['EnterpriseSalesProjectExpenseSnapshot'];
        readonly digest: string;
    };
    /** Native balance access and, for a cost target, expense access checked by Host. */
    readonly verifiedSalesObjective?: {
        readonly balance: EnterpriseContractTypes['EnterpriseSalesOrderBalance'];
        readonly costsVerified: boolean;
    };
    readonly verifiedSalesReview?: {
        readonly closing: EnterpriseContractTypes['EnterpriseSalesOrderBalance'];
        readonly opening: EnterpriseContractTypes['EnterpriseSalesOrderBalance'];
        readonly costs?: {
            readonly snapshot: EnterpriseContractTypes['EnterpriseSalesProjectExpenseSnapshot'];
            readonly digest: string;
            readonly summary: EnterpriseContractTypes['EnterpriseProjectCosts']['values'];
        };
    };
}
export interface QuoteLine {
    readonly id: string;
    readonly service: BusinessObjectRef;
    readonly title: string;
    readonly unit: string;
    readonly scope: string;
    readonly acceptanceCriteria: readonly string[];
    readonly unitPriceMinor: number;
    readonly quantity: number;
    readonly totalMinor: number;
}
export interface OrderLine extends Omit<QuoteLine, 'id'> {
    readonly quoteLineId: string;
}
export type BusinessEvidence = EvidenceRef;
export class BusinessDomainError extends Error {
    constructor(readonly code: string, readonly status = 409) { super(code); this.name = 'BusinessDomainError'; }
}
