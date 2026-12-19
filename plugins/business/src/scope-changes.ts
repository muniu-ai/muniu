// SPDX-License-Identifier: Apache-2.0
import { canonicalJson, parseEnterpriseContract, sameEnterpriseObject, type BusinessObjectRef, type ExternalObjectRef } from '@mn/contracts';
import type { BusinessCommand, BusinessCommandContext, BusinessState, OrderLine, QuoteLine, BusinessObject } from './model.js';
import { fail, json, money, type BusinessCommandTools } from './command-context.js';
import { applyBusinessEvents, businessDigest, businessObjectKey } from './state.js';
import { cast, entity, related, referenceId, sumUnits, withinUnits, addUnits, orderFinancials, businessDate, salesProjectLines, validateFinancialTimeline, type Units } from './fulfillment-queries.js';
const scopes = (lines: readonly OrderLine[]) => lines.map(line => ({ lineId: line.quoteLineId, service: line.service, title: line.title, unit: line.unit, quantity: line.quantity, scope: line.scope, acceptanceCriteria: line.acceptanceCriteria }));
export function decideChangeRequest(state: BusinessState, command: BusinessCommand, context: BusinessCommandContext, t: BusinessCommandTools) {
    const { events, source, current, check, create, event, confirm, evidence, activeService } = t;
    const finish = () => ({ events, primaryObjectKey: businessObjectKey('change_request', command.id) });
    const active = (object: BusinessObject) => { if (object.value.status !== 'active')
        fail('BUSINESS_STATE_CONFLICT'); };
    const salesPayment = () => {
        if (!context.verifiedSalesPayment) fail('SALES_PAYMENT_FACTS_REQUIRED', 503);
        const facts = parseEnterpriseContract('EnterpriseSalesPaymentChangeFacts', context.verifiedSalesPayment);
        for (const reference of [facts.order, facts.payment, ...(facts.adjustment ? [facts.adjustment] : [])]) {
            if (reference.tenantId !== context.tenantId || reference.workspaceId !== context.workspaceId || reference.provider !== 'sales')
                fail('OBJECT_SCOPE_MISMATCH', 403);
        }
        return facts;
    };
    const delivered = (projectId: string, lines: readonly OrderLine[]) => { const counts = new Map<string, bigint>(); for (const d of related(state, 'delivery_version', 'project', projectId))
        if (d.value.status === 'received')
            addUnits(counts, cast<Units[]>(d.value.lines)); withinUnits(counts, sumUnits(scopes(lines)), 'DELIVERY_QUANTITY_EXCEEDED'); };
    const verifiedSalesScope = (order: unknown) => {
        const verified = context.verifiedDeliveryScope;
        if (!verified || verified.order.provider !== 'sales' || verified.order.objectType !== 'order'
            || canonicalJson(verified.order) !== canonicalJson(order)) fail('SALES_CURRENT_ORDER_REQUIRED', 503);
        return verified.scope;
    };
    const replan = (project: BusinessObject, order: BusinessObjectRef | ExternalObjectRef, scopeLines: readonly Units[],
        milestones: Extract<BusinessCommand, { type: 'change_request.project_confirm' }>['milestones'], status = 'active') => {
        const id = project.reference.objectId;
        const replacements = new Map(milestones.map(item => [item.milestone.objectId, item]));
        if (replacements.size !== milestones.length) fail('MILESTONE_SCOPE_MISMATCH');
        const total = new Map<string, bigint>();
        for (const milestone of related(state, 'milestone', 'project', id)) {
            check(milestone, 'read', ['lines']);
            addUnits(total, replacements.get(milestone.reference.objectId)?.lines ?? cast<Units[]>(milestone.value.lines));
        }
        for (const replacement of milestones) {
            const milestone = source(replacement.milestone, 'milestone', ['lines'], 'write');
            if (referenceId(milestone.value.project) !== id || replacement.expectedStreamVersion !== milestone.reference.streamVersion)
                fail('MILESTONE_SCOPE_MISMATCH');
            const received = new Map<string, bigint>();
            for (const delivery of related(state, 'delivery_version', 'milestone', milestone.reference.objectId))
                if (delivery.value.status === 'received') addUnits(received, cast<Units[]>(delivery.value.lines));
            withinUnits(received, sumUnits(replacement.lines), 'DELIVERY_QUANTITY_EXCEEDED');
            event('milestone', milestone.reference.objectId, milestone.reference.streamVersion, 'milestone.replanned',
                { lines: replacement.lines, order, status: replacement.lines.length ? 'active' : 'removed' });
        }
        withinUnits(total, sumUnits(scopeLines), 'MILESTONE_QUANTITY_EXCEEDED');
        event('project', id, project.reference.streamVersion, 'project.scope_confirmed',
            { status, order, scopeLines, scopeHistory: [...cast<unknown[]>(project.value.scopeHistory ?? [{ effectiveDate: '0001-01-01', scopeLines: project.value.scopeLines }]),
                { effectiveDate: businessDate(context.now), scopeLines }] });
    };
    switch (command.type) {
        case 'change_request.prepare_sales_cancellation': {
            if (context.actorKind !== 'human') fail('HUMAN_CONFIRMATION_REQUIRED', 403);
            const project = source(command.project, 'project', ['order', 'scopeLines', 'status', 'changeRequestId'], 'write');
            active(project);
            const scope = verifiedSalesScope(project.value.order);
            if (canonicalJson(salesProjectLines(scope)) !== canonicalJson(project.value.scopeLines)) fail('PROJECT_SCOPE_PENDING');
            if (related(state, 'change_request', 'project', project.reference.objectId).some(change => !['completed', 'cancelled'].includes(String(change.value.status))))
                fail('CHANGE_REQUEST_PENDING');
            const received = new Map<string, bigint>(), reserved = sumUnits(command.lines);
            for (const delivery of related(state, 'delivery_version', 'project', project.reference.objectId))
                if (delivery.value.status === 'received') addUnits(received, cast<Units[]>(delivery.value.lines));
            const deliveredLines = [...received].map(([lineId, quantity]) => ({ lineId, quantity: Number(quantity) }));
            addUnits(reserved, deliveredLines);
            withinUnits(reserved, sumUnits(scope.scopeLines), 'CANCELLATION_EXCEEDS_UNFULFILLED');
            create('change_request', command.id, 'prepared', { ownerPrincipalId: String(project.value.ownerPrincipalId),
                ...(project.value.departmentId ? { departmentId: project.value.departmentId } : {}), kind: 'sales_order_cancellation',
                project: json(project.reference), order: project.value.order!, ...json({ cancelledLines: command.lines, deliveredLines }),
                commercialDescription: command.description, status: 'awaiting_external' });
            event('project', project.reference.objectId, project.reference.streamVersion, 'project.scope_blocked',
                { status: 'scope_pending', changeRequestId: command.id });
            return finish();
        }
        case 'change_request.observe_sales_cancellation': {
            const change = current('change_request', command.id, command.expectedStreamVersion, ['status', 'observedOrder', 'scopeLines']);
            if (change.value.kind !== 'sales_order_cancellation' || change.value.status !== 'awaiting_external') fail('BUSINESS_STATE_CONFLICT');
            const project = entity(state, 'project', referenceId(change.value.project)!);
            check(project, 'write', ['order', 'scopeLines']);
            const previous = cast<ExternalObjectRef>(change.value.order), scope = verifiedSalesScope(command.order);
            if (project.value.status !== 'scope_pending' || project.value.changeRequestId !== command.id
                || canonicalJson(project.value.order) !== canonicalJson(previous) || !sameEnterpriseObject(previous, command.order)
                || !Number.isSafeInteger(Number(previous.sourceVersion))
                || command.order.sourceVersion !== String(Number(previous.sourceVersion) + 1)
                || !scope.cancellation || scope.cancellation.previousVersion !== previous.sourceVersion
                || canonicalJson(scope.cancellation.changeReference) !== canonicalJson(change.reference)
                || canonicalJson(scope.cancellation.cancelledLines) !== canonicalJson(change.value.cancelledLines)) fail('SALES_CANCELLATION_MISMATCH');
            const removed = sumUnits(scope.cancellation.cancelledLines);
            const kept = cast<ReturnType<typeof salesProjectLines>>(project.value.scopeLines).map(line =>
                ({ ...line, quantity: line.quantity - Number(removed.get(line.lineId) ?? 0n) })).filter(line => line.quantity > 0);
            if (canonicalJson(kept) !== canonicalJson(salesProjectLines(scope))) fail('SALES_CANCELLATION_MISMATCH');
            event('change_request', command.id, command.expectedStreamVersion, 'change_request.sales_cancellation_observed',
                { status: 'awaiting_project_confirmation', observedOrder: command.order, scopeLines: kept, observedAt: context.now });
            return finish();
        }
        case 'change_request.prepare_sales_order': {
            if (context.actorKind !== 'human') fail('HUMAN_CONFIRMATION_REQUIRED', 403);
            const project = source(command.project, 'project', ['order', 'scopeLines'], 'write');
            active(project);
            const verified = context.verifiedDeliveryScope, order = project.value.order;
            if (!verified || verified.order.provider !== 'sales' || verified.order.objectType !== 'order'
                || canonicalJson(verified.order) !== canonicalJson(order)) fail('SALES_CURRENT_ORDER_REQUIRED', 503);
            if (related(state, 'change_request', 'project', project.reference.objectId).some(change => !['completed', 'cancelled'].includes(String(change.value.status))))
                fail('CHANGE_REQUEST_PENDING');
            create('change_request', command.id, 'prepared', { ownerPrincipalId: String(project.value.ownerPrincipalId),
                ...(project.value.departmentId ? { departmentId: project.value.departmentId } : {}), kind: 'sales_order_revision', project: json(project.reference),
                order: json(verified.order), changeKind: command.changeKind, commercialDescription: command.description, status: 'awaiting_external' });
            return finish();
        }
        case 'change_request.observe_sales_order_addition': {
            if (context.actorKind !== 'human') fail('HUMAN_CONFIRMATION_REQUIRED', 403);
            const change = current('change_request', command.id, command.expectedStreamVersion,
                ['status', 'observedOrder', 'additionMode', 'additionOriginalContract']);
            if (change.value.kind !== 'sales_order_revision' || change.value.status !== 'awaiting_external') fail('BUSINESS_STATE_CONFLICT');
            const project = entity(state, 'project', referenceId(change.value.project)!);
            check(project, 'write', ['order', 'scopeLines']);
            const original = cast<ExternalObjectRef>(change.value.order), scope = verifiedSalesScope(command.order), addition = scope.addition;
            if (!addition || scope.cancellation || sameEnterpriseObject(original, command.order)
                || canonicalJson(project.value.order) !== canonicalJson(original)
                || canonicalJson(addition.originalOrder) !== canonicalJson(original)
                || canonicalJson(addition.changeReference) !== canonicalJson(change.reference)
                || Date.parse(scope.activatedAt) < Date.parse(String(change.value.createdAt))
                || (change.value.changeKind !== 'scope' && addition.mode === 'same_contract')) fail('SALES_ORDER_ADDITION_MISMATCH');
            event('change_request', command.id, command.expectedStreamVersion, 'change_request.sales_addition_observed',
                { status: 'awaiting_project_confirmation', observedOrder: command.order, additionMode: addition.mode,
                    additionOriginalContract: addition.originalContract, observedAt: context.now });
            return finish();
        }
        case 'change_request.confirm_sales_order_addition': {
            if (context.actorKind !== 'human') fail('HUMAN_CONFIRMATION_REQUIRED', 403);
            const change = current('change_request', command.id, command.expectedStreamVersion, ['status', 'additionProject', 'observedOrder']);
            if (change.value.kind !== 'sales_order_revision' || change.value.status !== 'awaiting_project_confirmation') fail('BUSINESS_STATE_CONFLICT');
            const originalProject = entity(state, 'project', referenceId(change.value.project)!);
            const additionProject = source(command.project, 'project', ['order', 'scopeLines'], 'write');
            check(originalProject, 'write', ['order', 'scopeLines']);
            active(additionProject);
            const scope = verifiedSalesScope(change.value.observedOrder);
            if (additionProject.reference.objectId === originalProject.reference.objectId || scope.cancellation
                || canonicalJson(originalProject.value.order) !== canonicalJson(change.value.order)
                || canonicalJson(additionProject.value.order) !== canonicalJson(change.value.observedOrder)
                || canonicalJson(salesProjectLines(scope)) !== canonicalJson(additionProject.value.scopeLines)) fail('SALES_ORDER_ADDITION_MISMATCH');
            event('change_request', command.id, command.expectedStreamVersion, 'change_request.sales_addition_confirmed',
                { status: 'completed', additionProject: command.project, projectConfirmedBy: context.actorId, projectConfirmedAt: context.now });
            return finish();
        }
        case 'change_request.prepare_from_sales': {
            const project = source(command.project, 'project', ['order', 'scopeLines'], 'write');
            active(project);
            const facts = salesPayment();
            if (canonicalJson(facts.order) !== canonicalJson(project.value.order) || canonicalJson(facts.payment) !== canonicalJson(command.payment))
                fail('SOURCE_VERSION_CONFLICT');
            if (related(state, 'change_request', 'project', project.reference.objectId).some(change => !['completed', 'cancelled'].includes(String(change.value.status))))
                fail('CHANGE_REQUEST_PENDING');
            create('change_request', command.id, 'prepared', { ownerPrincipalId: String(project.value.ownerPrincipalId),
                ...(project.value.departmentId ? { departmentId: project.value.departmentId } : {}), kind: 'sales_payment_schedule',
                project: json(project.reference), order: json(facts.order), payment: json(facts.payment),
                beforeAmountCents: facts.amountCents, beforeDueDate: facts.dueDate, description: command.description, status: 'awaiting_external' });
            return finish();
        }
        case 'change_request.observe_sales': {
            const change = current('change_request', command.id, command.expectedStreamVersion,
                ['payment', 'observedPayment', 'observedAdjustment', 'observedAmountCents', 'observedDueDate']);
            if (change.value.kind !== 'sales_payment_schedule' || change.value.status !== 'awaiting_external') fail('BUSINESS_STATE_CONFLICT');
            const facts = salesPayment(), payment = cast<ExternalObjectRef>(change.value.payment), originalOrder = cast<ExternalObjectRef>(change.value.order);
            if (!facts.adjustment || canonicalJson(facts.payment) !== canonicalJson(command.payment)
                || canonicalJson(facts.adjustment) !== canonicalJson(command.adjustment)) fail('SOURCE_VERSION_CONFLICT');
            if (!sameEnterpriseObject(payment, facts.payment) || !sameEnterpriseObject(originalOrder, facts.order)) fail('OBJECT_SCOPE_MISMATCH', 403);
            const nextVersion = Number(facts.payment.sourceVersion), originalVersion = Number(payment.sourceVersion);
            if (!Number.isSafeInteger(originalVersion) || !Number.isSafeInteger(nextVersion) || nextVersion <= originalVersion) fail('SALES_PAYMENT_REVISION_MISMATCH');
            const project = source(cast<BusinessObjectRef>(change.value.project), 'project', ['order', 'scopeLines'], 'write');
            active(project);
            if (canonicalJson(project.value.order) !== canonicalJson(originalOrder)) fail('SOURCE_VERSION_CONFLICT');
            const orderMatches = canonicalJson(facts.order) === canonicalJson(originalOrder);
            const versionMatches = facts.priorPaymentVersion === payment.sourceVersion;
            const matches = orderMatches && versionMatches;
            event('change_request', command.id, command.expectedStreamVersion, 'change_request.sales_observed', {
                status: matches ? 'awaiting_project_confirmation' : 'conflict', observedPayment: json(facts.payment),
                observedAdjustment: json(facts.adjustment), observedAmountCents: facts.amountCents, observedDueDate: facts.dueDate,
                ...(facts.priorPaymentVersion === undefined ? {} : { priorPaymentVersion: facts.priorPaymentVersion }), observedAt: context.now,
                differenceCode: !orderMatches ? 'ORDER_VERSION_CHANGED' : versionMatches ? 'PAYMENT_TERMS_CHANGED' : 'PAYMENT_BASELINE_CONFLICT' });
            event('project', project.reference.objectId, project.reference.streamVersion, 'project.scope_blocked', { status: 'scope_pending', changeRequestId: command.id });
            return finish();
        }
        case 'change_request.prepare': {
            const project = source(command.project, 'project', ['scopeLines'], 'write');
            active(project);
            const order = source(cast<BusinessObjectRef>(project.value.order), 'order', ['scopeLines']);
            active(order);
            if (related(state, 'change_request', 'project', project.reference.objectId).some(c => !['completed', 'cancelled'].includes(String(c.value.status))))
                fail('CHANGE_REQUEST_PENDING');
            create('change_request', command.id, 'prepared', { ownerPrincipalId: String(project.value.ownerPrincipalId), ...(project.value.departmentId ? { departmentId: project.value.departmentId } : {}), project: json(project.reference), order: json(order.reference), contract: order.value.contract!, description: command.description, status: 'draft' });
            return finish();
        }
        case 'change_request.cancel': {
            const change = current('change_request', command.id, command.expectedStreamVersion, ['status']);
            const awaitingSales = change.value.kind === 'sales_order_revision' && change.value.status === 'awaiting_external';
            if (awaitingSales && context.actorKind !== 'human') fail('HUMAN_CONFIRMATION_REQUIRED', 403);
            if (!awaitingSales && !['draft', 'priced'].includes(String(change.value.status)))
                fail('BUSINESS_STATE_CONFLICT');
            event('change_request', command.id, command.expectedStreamVersion, 'change_request.cancelled', { status: 'cancelled' });
            return finish();
        }
        case 'change_request.price': {
            const change = current('change_request', command.id, command.expectedStreamVersion, ['description', 'lines', 'totalMinor']);
            if (change.value.status !== 'draft')
                fail('BUSINESS_STATE_CONFLICT');
            const project = source(cast<BusinessObjectRef>(change.value.project), 'project', ['scopeLines']);
            active(project);
            const order = source(cast<BusinessObjectRef>(change.value.order), 'order', ['lines', 'totalMinor'], 'write');
            active(order);
            const contract = entity(state, 'contract', referenceId(order.value.contract)!);
            check(contract, 'read', ['lines', 'totalMinor']);
            active(contract);
            if (contract.value.discountMinor) fail('DISCOUNTED_CONTRACT_REQUIRES_NEW_ORDER');
            const previous = cast<OrderLine[]>(order.value.lines);
            const lines: OrderLine[] = command.lines.map((line, index) => {
                if ('orderLineId' in line) {
                    const old = previous.find(old => old.quoteLineId === line.orderLineId);
                    if (!old)
                        fail('ORDER_LINE_NOT_FOUND');
                    return { ...old!, quantity: line.quantity, totalMinor: money(BigInt(old!.unitPriceMinor) * BigInt(line.quantity)) };
                }
                const service = source(line.service, 'service_version', ['unitPriceMinor', 'scope', 'acceptanceCriteria']);
                activeService(service);
                return { quoteLineId: 'change-' + businessDigest([command.id, index]).slice(0, 24), service: service.reference, title: String(service.value.title), unit: String(service.value.unit), scope: String(service.value.scope), acceptanceCriteria: cast<string[]>(service.value.acceptanceCriteria), unitPriceMinor: Number(service.value.unitPriceMinor), quantity: line.quantity, totalMinor: money(BigInt(Number(service.value.unitPriceMinor)) * BigInt(line.quantity)) };
            });
            if (new Set(lines.map(line => line.quoteLineId)).size !== lines.length)
                fail('DUPLICATE_QUOTE_LINE', 400);
            delivered(project.reference.objectId, lines);
            const totalMinor = money(lines.reduce((sum, line) => sum + BigInt(line.totalMinor), 0n));
            event('change_request', command.id, command.expectedStreamVersion, 'change_request.priced', { status: 'priced', lines, scopeLines: scopes(lines), totalMinor, contractTotalMinor: money(BigInt(Number(contract.value.totalMinor)) - BigInt(Number(order.value.totalMinor)) + BigInt(totalMinor)), commercialPreparedByPrincipalId: context.actorId, contract: contract.reference });
            return finish();
        }
        case 'change_request.approve': {
            const change = current('change_request', command.id, command.expectedStreamVersion, ['lines', 'totalMinor', 'contractTotalMinor'], 'business_approve');
            if (change.value.status !== 'priced')
                fail('BUSINESS_STATE_CONFLICT');
            const project = source(cast<BusinessObjectRef>(change.value.project), 'project', ['scopeLines']);
            active(project);
            const order = source(cast<BusinessObjectRef>(change.value.order), 'order', ['lines', 'totalMinor']);
            active(order);
            const contract = source(cast<BusinessObjectRef>(change.value.contract), 'contract', ['lines', 'totalMinor']);
            active(contract);
            if (contract.value.discountMinor) fail('DISCOUNTED_CONTRACT_REQUIRES_NEW_ORDER');
            const lines = cast<OrderLine[]>(change.value.lines);
            delivered(project.reference.objectId, lines);
            for (const line of lines)
                if (!cast<OrderLine[]>(order.value.lines).some(old => old.quoteLineId === line.quoteLineId))
                    activeService(source(line.service, 'service_version', ['unitPriceMinor', 'scope', 'acceptanceCriteria']));
            if (change.value.preparedByPrincipalId === context.actorId)
                fail('SEPARATION_OF_DUTIES_REQUIRED', 403);
            evidence(command.evidence, change);
            const approvalId = confirm({ ...change, value: { ...change.value, preparedByPrincipalId: change.value.commercialPreparedByPrincipalId! } }, ['lines', 'totalMinor', 'contractTotalMinor']);
            check(order, 'business_approve', ['lines', 'totalMinor']);
            check(contract, 'business_approve', ['lines', 'totalMinor']);
            const amended = new Map(cast<QuoteLine[]>(contract.value.lines).map(line => [line.id, { ...line }]));
            for (const old of cast<OrderLine[]>(order.value.lines)) {
                const line = amended.get(old.quoteLineId);
                if (!line || line.quantity < old.quantity)
                    fail('CONTRACT_ALLOCATION_EXCEEDED');
                amended.set(old.quoteLineId, { ...line, quantity: line.quantity - old.quantity, totalMinor: money(BigInt(line.unitPriceMinor) * BigInt(line.quantity - old.quantity)) });
            }
            for (const line of lines) {
                const existing = amended.get(line.quoteLineId), quantity = (existing?.quantity ?? 0) + line.quantity;
                if (!Number.isSafeInteger(quantity))
                    fail('MONEY_OUT_OF_RANGE');
                const { quoteLineId, ...terms } = line;
                amended.set(quoteLineId, { ...terms, id: quoteLineId, quantity, totalMinor: money(BigInt(line.unitPriceMinor) * BigInt(quantity)) });
            }
            const contractLines = [...amended.values()].filter(line => line.quantity > 0);
            event('contract', contract.reference.objectId, contract.reference.streamVersion, 'contract.amended', { lines: contractLines, scopeLines: contractLines.map(({ id, ...line }) => ({ ...scopes([{ ...line, quoteLineId: id }])[0] })), totalMinor: change.value.contractTotalMinor, changeRequestId: command.id });
            const updatedContract = entity(applyBusinessEvents(state, events), 'contract', contract.reference.objectId);
            event('order', order.reference.objectId, order.reference.streamVersion, 'order.amended', { lines, scopeLines: scopes(lines), totalMinor: change.value.totalMinor, termsHistory: [...cast<unknown[]>(order.value.termsHistory ?? [{ effectiveDate: '0001-01-01', totalMinor: order.value.totalMinor }]), { effectiveDate: businessDate(context.now), totalMinor: change.value.totalMinor }], contract: updatedContract.reference, changeRequestId: command.id });
            const updated = applyBusinessEvents(state, events);
            validateFinancialTimeline(updated, order.reference.objectId);
            event('project', project.reference.objectId, project.reference.streamVersion, 'project.scope_blocked', { status: 'scope_pending', changeRequestId: command.id });
            event('change_request', command.id, command.expectedStreamVersion, 'change_request.approved', { status: 'approved', approvalId, evidence: command.evidence, approvedAt: context.now, order: entity(updated, 'order', order.reference.objectId).reference });
            return finish();
        }
        case 'change_request.project_confirm': {
            if (entity(state, 'change_request', command.id).value.kind === 'sales_order_cancellation') {
                const change = current('change_request', command.id, command.expectedStreamVersion, ['project', 'status', 'scopeLines']);
                if (change.value.status !== 'awaiting_project_confirmation') fail('BUSINESS_STATE_CONFLICT');
                if (context.actorKind !== 'human') fail('HUMAN_CONFIRMATION_REQUIRED', 403);
                const project = entity(state, 'project', referenceId(change.value.project)!);
                check(project, 'write', ['order', 'scopeLines']);
                if (project.value.status !== 'scope_pending' || project.value.changeRequestId !== change.reference.objectId
                    || canonicalJson(project.value.order) !== canonicalJson(change.value.order)) fail('PROJECT_SCOPE_PENDING');
                const scope = salesProjectLines(verifiedSalesScope(change.value.observedOrder));
                if (canonicalJson(scope) !== canonicalJson(change.value.scopeLines)) fail('SALES_CANCELLATION_MISMATCH');
                replan(project, cast<ExternalObjectRef>(change.value.observedOrder), scope, command.milestones, scope.length ? 'active' : 'cancelled');
                event('change_request', command.id, command.expectedStreamVersion, 'change_request.completed',
                    { status: 'completed', projectConfirmedBy: context.actorId, projectConfirmedAt: context.now });
                return finish();
            }
            if (entity(state, 'change_request', command.id).value.kind === 'sales_payment_schedule') {
                const change = current('change_request', command.id, command.expectedStreamVersion, ['project', 'status', 'differenceCode']);
                if (change.value.status !== 'awaiting_project_confirmation') fail('BUSINESS_STATE_CONFLICT');
                if (context.actorKind !== 'human') fail('HUMAN_CONFIRMATION_REQUIRED', 403);
                if (command.milestones.length) fail('MILESTONE_SCOPE_MISMATCH');
                const project = entity(state, 'project', referenceId(change.value.project)!);
                check(project, 'write', ['order', 'scopeLines']);
                if (project.value.status !== 'scope_pending' || project.value.changeRequestId !== command.id) fail('PROJECT_SCOPE_PENDING');
                if (canonicalJson(project.value.order) !== canonicalJson(change.value.order)) fail('SOURCE_VERSION_CONFLICT');
                event('project', project.reference.objectId, project.reference.streamVersion, 'project.scope_confirmed', {
                    status: 'active', order: project.value.order, scopeLines: project.value.scopeLines });
                event('change_request', command.id, command.expectedStreamVersion, 'change_request.completed', {
                    status: 'completed', projectConfirmedBy: context.actorId, projectConfirmedAt: context.now });
                return finish();
            }
            const change = current('change_request', command.id, command.expectedStreamVersion, ['project', 'scopeLines']);
            if (change.value.status !== 'approved')
                fail('BUSINESS_STATE_CONFLICT');
            if (context.actorKind !== 'human')
                fail('HUMAN_CONFIRMATION_REQUIRED', 403);
            const project = entity(state, 'project', referenceId(change.value.project)!);
            check(project, 'write', ['scopeLines']);
            if (project.value.status !== 'scope_pending' || project.value.changeRequestId !== command.id)
                fail('PROJECT_SCOPE_PENDING');
            const order = source(cast<BusinessObjectRef>(change.value.order), 'order', ['scopeLines']);
            replan(project, order.reference, cast<Units[]>(order.value.scopeLines), command.milestones);
            event('change_request', command.id, command.expectedStreamVersion, 'change_request.completed', { status: 'completed', projectConfirmedBy: context.actorId, projectConfirmedAt: context.now });
            return finish();
        }
        default: return fail('BUSINESS_COMMAND_UNSUPPORTED', 400);
    }
}
