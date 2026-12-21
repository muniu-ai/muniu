// SPDX-License-Identifier: Apache-2.0
import type { EnterpriseContractTypes as Types } from '@mn/contracts';
import { EnterpriseError, type EnterpriseActor } from '@mn/enterprise-services';
import type { EnterpriseWecomNotices } from './enterprise-wecom-notices.js';
import type { EnterpriseWecomIngress } from './enterprise-wecom-ingress.js';
import type { EnterpriseWecomRegistry } from './enterprise-wecom-registry.js';

export async function dispatchEnterpriseWecom(options: {
  operationId: string; params: Readonly<Record<string, string>>; actor: EnterpriseActor;
  input: unknown; key?: string; wecom?: EnterpriseWecomRegistry; ingress?: EnterpriseWecomIngress; notices?: EnterpriseWecomNotices;
}): Promise<{ handled: false } | { handled: true; value: unknown }> {
  const { operationId, params, actor, input, key, wecom } = options;
  const workspaceId = params.workspaceId!;
  if (['listWecomNotices', 'getWecomNotice', 'prepareWecomNotice', 'decideWecomNotice', 'reconcileWecomNotice'].includes(operationId)) {
    const service = options.notices;
    if (!service) {
      if (operationId === 'listWecomNotices') return { handled: true, value: { items: [], hasMore: false } };
      throw new EnterpriseError('WECOM_RUNTIME_UNCONFIGURED', 503);
    }
    if (operationId === 'listWecomNotices') return { handled: true, value: await service.inbox(actor, workspaceId) };
    const id = params.noticeId!;
    if (!/^[a-f0-9]{64}$/u.test(id)) throw new EnterpriseError('NOTICE_NOT_FOUND', 404);
    if (operationId === 'getWecomNotice') return { handled: true, value: (await service.inbox(actor, workspaceId, id)).items[0] };
    if (!key) throw new EnterpriseError('IDEMPOTENCY_KEY_REQUIRED', 400);
    const data = input as Types['WecomNoticeDecision'];
    const result = operationId === 'prepareWecomNotice'
      ? await service.prepareCandidate(actor, workspaceId, id, key, input as Types['WecomNoticePreparation'])
      : operationId === 'decideWecomNotice'
        ? await service.decide(actor, id, data.expectedStreamVersion, data.digest, data.decision,
          { kind: 'decision', key, workspaceId, id, input: data })
        : await service.reconcile(actor, id, data.expectedStreamVersion,
          { kind: 'reconcile', key, workspaceId, id, input: input as Types['WecomNoticeReconciliation'] });
    return { handled: true, value: { id, workspaceId, status: result.status, streamVersion: result.streamVersion, digest: result.digest } };
  }
  if (!['getWecomConnectionState', 'configureWecomConnection', 'getWecomConnection', 'bindWecomMember', 'revokeWecomMember'].includes(operationId)) return { handled: false };
  if (!wecom) throw new EnterpriseError('WECOM_RUNTIME_UNCONFIGURED', 503);
  switch (operationId) {
    case 'getWecomConnectionState': {
      if (!options.ingress || options.ingress.registry !== wecom) throw new EnterpriseError('WECOM_RUNTIME_UNCONFIGURED', 503);
      const current = await options.ingress.connectionState(actor, workspaceId, params.connectionId!);
      return { handled: true, value: { status: current.status, unknownGapCount: current.gaps.length, observedAt: current.observedAt ?? null } };
    }
    case 'configureWecomConnection': return { handled: true, value: await wecom.configure(actor, workspaceId, key!, input as Types['WecomConnectionWrite']) };
    case 'getWecomConnection': return { handled: true, value: await wecom.get(actor, workspaceId, params.connectionId!) };
    case 'bindWecomMember': return { handled: true, value: await wecom.bindMember(actor, workspaceId, params.connectionId!, key!, input as Types['WecomMemberMappingWrite']) };
    case 'revokeWecomMember': return { handled: true, value: await wecom.revokeMember(actor, workspaceId, params.connectionId!, params.userId!, (input as Types['WecomMemberMappingRevoke']).expectedStreamVersion, key!) };
    default: return { handled: false };
  }
}
