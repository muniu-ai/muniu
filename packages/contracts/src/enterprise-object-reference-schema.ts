// SPDX-License-Identifier: Apache-2.0
import type { JsonObject } from './json.js';
import { ENTERPRISE_OBJECT_TYPES } from './enterprise-object-types.js';

const text = { type: 'string', minLength: 1 };
const properties = {
  tenantId: text, workspaceId: text, provider: text, objectType: { type: 'string', enum: [...ENTERPRISE_OBJECT_TYPES] }, objectId: text,
  sourceVersion: text, digest: { type: 'string', pattern: '^[0-9a-f]{64}$' }, observedAt: { type: 'string', format: 'date-time' }, permissionRef: text,
};

/** Narrow provider/type branches share the authoritative external reference fields. */
export function externalObjectReferenceSchema(narrow: { provider?: JsonObject; objectType?: JsonObject } = {}): JsonObject {
  return { type: 'object', additionalProperties: false, properties: { ...properties, ...narrow }, required: Object.keys(properties) };
}
