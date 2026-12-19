// SPDX-License-Identifier: Apache-2.0
import type { EnterpriseProviderObjectReference } from './enterprise-types.js';

/** Version-independent identity; local keys retain their existing persisted shape. */
export function enterpriseObjectIdentity(reference: EnterpriseProviderObjectReference): readonly string[] {
  const local = [reference.tenantId, reference.workspaceId, reference.objectType, reference.objectId];
  return 'provider' in reference ? [...local, reference.provider] : local;
}

export function sameEnterpriseObject(left: EnterpriseProviderObjectReference, right: EnterpriseProviderObjectReference): boolean {
  const a = enterpriseObjectIdentity(left), b = enterpriseObjectIdentity(right);
  return a.length === b.length && a.every((part, index) => part === b[index]);
}
