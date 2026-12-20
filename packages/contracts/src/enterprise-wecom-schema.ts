// SPDX-License-Identifier: Apache-2.0
import type { JsonObject } from './json.js';

const text = { type: 'string', minLength: 1, maxLength: 200, pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$' };
const version = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const expectedVersion = { ...version, minimum: 0 };
const aggregate = { id: text, tenantId: text, workspaceId: text, streamVersion: version };
const object = (properties: Record<string, JsonObject>): JsonObject => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});

export const ENTERPRISE_WECOM_SCHEMAS: Readonly<Record<string, JsonObject>> = {
  WecomConnectionState: object({ status: { type: 'string', enum: ['unknown', 'connected', 'disconnected'] },
    unknownGapCount: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    observedAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] } }),
  WecomConnectionWrite: object({ id: text, expectedStreamVersion: expectedVersion, corpId: text, botId: text, credentialRef: text, enabled: { type: 'boolean' } }),
  WecomConnectionView: object({ ...aggregate, corpId: text, botId: text, credentialVersion: version, enabled: { type: 'boolean' } }),
  WecomMemberMappingWrite: object({ expectedStreamVersion: expectedVersion, userId: text, principalId: text }),
  WecomMemberMappingRevoke: object({ expectedStreamVersion: version }),
  WecomMemberMappingView: object({ ...aggregate, connectionId: text, corpId: text, botId: text, userId: text, principalId: text,
    issuer: text, subject: text, sessionEpoch: version, status: { type: 'string', enum: ['active', 'revoked'] } }),
};
