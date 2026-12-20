// SPDX-License-Identifier: Apache-2.0
import type { EnterpriseContractTypes as Types } from '@mn/contracts';
import { EnterpriseError, type EnterpriseActor } from '@mn/enterprise-services';
import type { EnterpriseWecomIngress } from './enterprise-wecom-ingress.js';
import type { EnterpriseWecomRegistry } from './enterprise-wecom-registry.js';

export async function dispatchEnterpriseWecom(options: {
  operationId: string; params: Readonly<Record<string, string>>; actor: EnterpriseActor;
  input: unknown; key?: string; wecom?: EnterpriseWecomRegistry; ingress?: EnterpriseWecomIngress;
}): Promise<{ handled: false } | { handled: true; value: unknown }> {
  const { operationId, params, actor, input, key, wecom } = options;
  if (!['getWecomConnectionState', 'configureWecomConnection', 'getWecomConnection', 'bindWecomMember', 'revokeWecomMember'].includes(operationId)) return { handled: false };
  if (!wecom) throw new EnterpriseError('WECOM_RUNTIME_UNCONFIGURED', 503);
  const workspaceId = params.workspaceId!;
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
