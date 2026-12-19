// SPDX-License-Identifier: Apache-2.0
import { canonicalJson, parseEnterpriseContract, type BusinessObjectRef } from '@mn/contracts';
import type { BusinessCommand, BusinessCommandContext, BusinessState } from './model.js';
import { fail, json, money, type BusinessCommandTools } from './command-context.js';
import { businessObjectKey } from './state.js';
import { businessDate, cast, orderFinancials, projectCosts, projectProgress, referenceId, related } from './fulfillment-queries.js';
import { BUSINESS_FIELD_CLASSES } from './access.js';
function compareTarget(metric: BusinessObjectRef, targetMinor: number, actualMinor: number) {
    const varianceMinor = actualMinor - targetMinor;
    if (!Number.isSafeInteger(varianceMinor)) fail('MONEY_OUT_OF_RANGE', 400);
    return { metric, targetMinor, actualMinor, varianceMinor };
}
export function decideReview(state: BusinessState, command: BusinessCommand, context: BusinessCommandContext, t: BusinessCommandTools) {
    const { events, source, check, create } = t;
    const finish = (type: string) => ({ events, primaryObjectKey: businessObjectKey(type, command.id) });
    if (command.type === 'metric.publish') {
        if (context.actorKind !== 'human')
            fail('HUMAN_CONFIRMATION_REQUIRED', 403);
        create('metric_definition', command.id, 'published', { metric: command.metric, title: command.title, algorithmVersion: 'business-balances-v1' });
        return finish('metric_definition');
    }
    if (command.type === 'objective.create_from_sales') {
        if (context.actorKind !== 'human') fail('HUMAN_CONFIRMATION_REQUIRED', 403);
        if (command.periodStart > command.periodEnd) fail('REVIEW_PERIOD_INVALID', 400);
        const project = source(command.project, 'project', ['order', 'scopeLines']);
        const metric = source(command.metric, 'metric_definition', ['metric', 'algorithmVersion']);
        const verified = context.verifiedSalesObjective;
        if (!verified || !verified.balance) fail('SALES_REVIEW_FACTS_REQUIRED', 503);
        if (project.value.status !== 'active' || canonicalJson(project.value.order) !== canonicalJson(command.order)
            || canonicalJson(verified.balance.reference) !== canonicalJson(command.order))
            fail('SALES_REVIEW_SCOPE_MISMATCH');
        const cost = metric.value.metric === 'confirmed_cost';
        if (cost && !verified.costsVerified) fail('COST_SCOPE_REQUIRED', 403);
        create('operating_objective', command.id, 'created', json({ order: command.order, project: project.reference,
            metric: metric.reference, periodStart: command.periodStart, periodEnd: command.periodEnd,
            ...(cost ? { costTargetMinor: command.targetMinor } : { targetMinor: command.targetMinor }),
            responsiblePrincipalId: context.actorId }));
        return finish('operating_objective');
    }
    if (command.type === 'objective.create') {
        if (context.actorKind !== 'human')
            fail('HUMAN_CONFIRMATION_REQUIRED', 403);
        if (command.periodStart > command.periodEnd)
            fail('REVIEW_PERIOD_INVALID', 400);
        const order = source(command.order, 'order', ['totalMinor']), metric = source(command.metric, 'metric_definition', ['metric', 'algorithmVersion']);
        if (metric.value.metric === 'confirmed_cost')
            check(order, 'read', ['totalMinor']);
        create('operating_objective', command.id, 'created', { ...(order.value.departmentId ? { departmentId: order.value.departmentId } : {}), ...json({ order: order.reference, metric: metric.reference, periodStart: command.periodStart, periodEnd: command.periodEnd, ...(metric.value.metric === 'confirmed_cost' ? { costTargetMinor: command.targetMinor } : { targetMinor: command.targetMinor }), responsiblePrincipalId: context.actorId }) });
        return finish('operating_objective');
    }
    if (command.type === 'business_review.snapshot_from_sales') {
        const verified = context.verifiedSalesReview;
        if (!verified || context.actorKind !== 'human') fail('SALES_REVIEW_FACTS_REQUIRED', 503);
        const project = source(command.project, 'project', ['order', 'scopeLines']);
        if (project.value.status !== 'active' || canonicalJson(project.value.order) !== canonicalJson(command.order))
            fail('SALES_REVIEW_SCOPE_MISMATCH');
        const closing = parseEnterpriseContract('EnterpriseSalesOrderBalance', verified.closing);
        const opening = parseEnterpriseContract('EnterpriseSalesOrderBalance', verified.opening);
        const prior = new Date(command.periodStart + 'T00:00:00.000Z');
        prior.setUTCDate(prior.getUTCDate() - 1);
        if (command.periodStart > command.periodEnd || command.periodEnd > businessDate(context.now)
            || closing.asOfDate !== command.periodEnd || opening.asOfDate !== prior.toISOString().slice(0, 10)
            || canonicalJson(closing.reference) !== canonicalJson(command.order)
            || canonicalJson(opening.reference) !== canonicalJson(command.order))
            fail('SALES_REVIEW_SCOPE_MISMATCH');
        const projectObjects = [project, ...[...state.objects.values()].filter(object =>
            ['milestone', 'delivery_version', 'customer_acceptance'].includes(object.reference.objectType)
            && referenceId(object.value.project) === project.reference.objectId)];
        for (const object of projectObjects) {
            const fields = BUSINESS_FIELD_CLASSES[object.reference.objectType as keyof typeof BUSINESS_FIELD_CLASSES];
            check(object, 'read', Object.keys(object.value).filter(field => fields[field] === 'public'));
        }
        const period = Object.fromEntries((['grossReceivedMinor', 'refundedMinor', 'reversedMinor', 'netReceivedMinor', 'writtenOffMinor'] as const)
            .map(field => [field, closing.values[field] - opening.values[field]]));
        let costMetrics: Record<string, unknown> | undefined;
        if (command.includeCosts) {
            const costs = verified.costs;
            if (!costs) fail('SALES_COST_SNAPSHOT_REQUIRED', 503);
            const snapshot = parseEnterpriseContract('EnterpriseSalesProjectExpenseSnapshot', costs.snapshot);
            if (canonicalJson(snapshot.projectReference) !== canonicalJson(project.reference)
                || canonicalJson(snapshot.orderReference) !== canonicalJson(command.order)
                || costs.summary.confirmedCostMinor !== snapshot.totalCents) fail('SALES_REVIEW_SCOPE_MISMATCH');
            const report = state.objects.get(businessObjectKey('business_review', String(project.value.costReportId)));
            const throughEnd = snapshot.expenses.filter(expense => expense.businessDate <= command.periodEnd);
            const confirmedCostMinor = money(throughEnd.reduce((sum, expense) => sum + BigInt(expense.amountCents), 0n));
            const complete = !!report && report.value.purpose === 'cost_completion' && report.value.snapshotDigest === costs.digest
                && throughEnd.length === snapshot.expenses.length && snapshot.draftCount === 0 && costs.summary.costsComplete;
            const periodCost = throughEnd.filter(expense => expense.businessDate >= command.periodStart)
                .reduce((sum, expense) => sum + BigInt(expense.amountCents), 0n);
            costMetrics = { costsComplete: complete, confirmedCostMinor,
                marginMinor: complete ? closing.values.totalMinor - confirmedCostMinor : null, periodCostMinor: money(periodCost) };
        }
        const financialSources: BusinessObjectRef[] = [], costSources = [project.reference];
        let objectiveResult: ReturnType<typeof compareTarget> | undefined;
        if (command.objective) {
            const objective = source(command.objective, 'operating_objective', ['order', 'project', 'periodStart', 'periodEnd', 'metric']);
            if (canonicalJson(objective.value.order) !== canonicalJson(command.order)
                || referenceId(objective.value.project) !== project.reference.objectId
                || objective.value.periodStart !== command.periodStart || objective.value.periodEnd !== command.periodEnd)
                fail('OBJECTIVE_PERIOD_MISMATCH');
            const metric = source(cast<BusinessObjectRef>(objective.value.metric), 'metric_definition', ['metric', 'algorithmVersion']);
            if (metric.value.metric === 'confirmed_cost') {
                check(objective, 'read', ['costTargetMinor']);
                if (!costMetrics) fail('COST_SCOPE_REQUIRED', 403);
                costSources.push(objective.reference, metric.reference);
                costMetrics.objectiveResult = compareTarget(metric.reference, Number(objective.value.costTargetMinor), Number(costMetrics.periodCostMinor));
            } else {
                check(objective, 'read', ['targetMinor']);
                financialSources.push(objective.reference, metric.reference);
                const actual = metric.value.metric === 'net_received' ? period.netReceivedMinor : closing.values.outstandingMinor;
                objectiveResult = compareTarget(metric.reference, Number(objective.value.targetMinor), Number(actual));
            }
        }
        create('business_review', command.id, 'recorded', { ownerPrincipalId: String(project.value.ownerPrincipalId),
            ...(project.value.departmentId ? { departmentId: project.value.departmentId } : {}),
            purpose: 'operating_review', algorithmVersion: 'sales-balances-v1',
            ...json({ order: command.order, project: project.reference, periodStart: command.periodStart, periodEnd: command.periodEnd,
                observedAt: context.now, sourceRefs: projectObjects.map(object => object.reference), financialSources,
                ...(objectiveResult ? { objectiveResult } : {}),
                financialMetrics: { ...closing.values, period }, deliveryMetrics: projectProgress(state, project.reference.objectId, command.periodEnd),
                ...(costMetrics ? { costMetrics, costSources, salesCostDigest: verified.costs!.digest } : {}) }) });
        return finish('business_review');
    }
    if (command.type !== 'business_review.snapshot')
        return fail('BUSINESS_COMMAND_UNSUPPORTED', 400);
    const order = source(command.order, 'order', ['totalMinor', 'scopeLines']);
    if (order.value.status !== 'active')
        fail('ORDER_NOT_ACTIVE');
    if (command.periodStart > command.periodEnd || command.periodEnd > businessDate(context.now))
        fail('REVIEW_PERIOD_INVALID', 400);
    const all = [order, ...[...state.objects.values()].filter(object => referenceId(object.value.order) === order.reference.objectId && !['business_review', 'operating_objective'].includes(object.reference.objectType))];
    const refs: BusinessObjectRef[] = [];
    for (const object of all) {
        if (object.reference.objectType === 'expense' && !command.includeCosts)
            continue;
        const fields = BUSINESS_FIELD_CLASSES[object.reference.objectType as keyof typeof BUSINESS_FIELD_CLASSES];
        check(object, 'read', Object.keys(object.value).filter(field => command.includeCosts || fields[field] !== 'cost'));
        refs.push(object.reference);
    }
    const financial = orderFinancials(state, order.reference.objectId, command.periodEnd);
    const priorDay = new Date(command.periodStart + 'T00:00:00.000Z');
    priorDay.setUTCDate(priorDay.getUTCDate() - 1);
    const opening = orderFinancials(state, order.reference.objectId, priorDay.toISOString().slice(0, 10));
    const period = { grossReceivedMinor: financial.grossReceivedMinor - opening.grossReceivedMinor, refundedMinor: financial.refundedMinor - opening.refundedMinor, reversedMinor: financial.reversedMinor - opening.reversedMinor, netReceivedMinor: financial.netReceivedMinor - opening.netReceivedMinor, writtenOffMinor: financial.writtenOffMinor - opening.writtenOffMinor };
    const project = related(state, 'project', 'order', order.reference.objectId)[0];
    if(command.includeCosts&&project?.value.costReportId){const report=state.objects.get(businessObjectKey('business_review',String(project.value.costReportId)));if(report){check(report,'read',Object.keys(report.value));refs.push(report.reference);}}
    const costs = command.includeCosts && project ? projectCosts(state, project.reference.objectId, command.periodEnd) : undefined;
    const periodCost = command.includeCosts ? money(related(state, 'expense', 'order', order.reference.objectId).filter(e => e.value.status === 'confirmed' && String(e.value.businessDate) >= command.periodStart && String(e.value.businessDate) <= command.periodEnd).reduce((sum, e) => sum + BigInt(Number(e.value.amountMinor)), 0n)) : undefined;
    let objectiveResult: unknown, costObjectiveResult: unknown;
    if (command.objective) {
        const objective = source(command.objective, 'operating_objective', ['periodStart', 'periodEnd', 'metric']);
        if (referenceId(objective.value.order) !== order.reference.objectId || objective.value.periodStart !== command.periodStart || objective.value.periodEnd !== command.periodEnd)
            fail('OBJECTIVE_PERIOD_MISMATCH');
        const metric = source(cast<BusinessObjectRef>(objective.value.metric), 'metric_definition', ['metric', 'algorithmVersion']);
        check(objective, 'read', [metric.value.metric === 'confirmed_cost' ? 'costTargetMinor' : 'targetMinor']);
        if (metric.value.metric === 'confirmed_cost' && !command.includeCosts)
            fail('COST_SCOPE_REQUIRED', 403);
        refs.push(objective.reference, metric.reference);
        const actualMinor = metric.value.metric === 'net_received' ? period.netReceivedMinor : metric.value.metric === 'outstanding' ? financial.outstandingMinor : periodCost;
        // Cost results remain in the cost-protected section.
        if (metric.value.metric === 'confirmed_cost')
            costObjectiveResult = compareTarget(metric.reference, Number(objective.value.costTargetMinor), Number(actualMinor));
        else
            objectiveResult = compareTarget(metric.reference, Number(objective.value.targetMinor), Number(actualMinor));
    }
    create('business_review', command.id, 'recorded', { ...(order.value.departmentId ? { departmentId: order.value.departmentId } : {}), purpose: 'operating_review', algorithmVersion: 'business-balances-v1', ...json({ order: order.reference, periodStart: command.periodStart, periodEnd: command.periodEnd, observedAt: context.now, sourceRefs: refs.filter(ref => ['order', 'project', 'milestone', 'delivery_version', 'customer_acceptance'].includes(ref.objectType)), financialSources: refs.filter(ref => !['expense', 'project', 'milestone', 'delivery_version', 'customer_acceptance'].includes(ref.objectType)), ...(command.includeCosts ? { costSources: refs.filter(ref => ['order', 'project', 'expense', 'operating_objective', 'metric_definition','business_review'].includes(ref.objectType)) } : {}), financialMetrics: { ...financial, period }, deliveryMetrics: project ? projectProgress(state, project.reference.objectId, command.periodEnd) : null, ...(command.includeCosts ? { costMetrics: { ...(costs ?? { costsComplete: false, confirmedCostMinor: 0, marginMinor: null }), periodCostMinor: periodCost, ...(costObjectiveResult ? { objectiveResult: costObjectiveResult } : {}) } } : {}), ...(command.objective ? { objective: command.objective } : {}), ...(objectiveResult ? { objectiveResult } : {}) }) });
    return finish('business_review');
}
