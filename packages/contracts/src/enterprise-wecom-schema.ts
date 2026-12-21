// SPDX-License-Identifier: Apache-2.0
import type { JsonObject } from './json.js';

const text = { type: 'string', minLength: 1, maxLength: 200, pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$' };
const version = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const expectedVersion = { ...version, minimum: 0 };
const aggregate = { id: text, tenantId: text, workspaceId: text, streamVersion: version };
const object = (properties: Record<string, JsonObject>): JsonObject => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});

const digest = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const nullable = (schema: JsonObject) => ({ anyOf: [schema, { type: 'null' }] });
const noticeState = { type: 'string', enum: ['candidate', 'awaiting_approval', 'queued', 'committed', 'needs_reconciliation',
  'accepted_by_channel', 'declined', 'not_sent', 'blocked'] };
const noticeCommand = { expectedStreamVersion: version, digest };
const noticeIdentity = { id: digest, workspaceId: text, streamVersion: expectedVersion, status: noticeState, digest };
export const ENTERPRISE_WECOM_SCHEMAS: Readonly<Record<string, JsonObject>> = {
  WecomNoticeView: object({ ...noticeIdentity, goalVersion: version, goalTitle: nullable({ type: 'string', maxLength: 1024 }),
    destination: nullable({ type: 'string', enum: ['group', 'single'] }),
    destinationHint: nullable({ type: 'string', pattern: '^[a-f0-9]{12}$' }),
    content: nullable({ type: 'string', maxLength: 4096 }), operationKey: nullable(text), receiptDigest: nullable(digest),
    expiresAt: { type: 'string', format: 'date-time' }, canDecide: { type: 'boolean' }, canReconcile: { type: 'boolean' },
    receivedAt: nullable({ type: 'string', format: 'date-time' }), reviewer: { type: 'boolean' },
    auditAvailable: { type: 'boolean' }, expired: { type: 'boolean' } }),
  WecomNoticeList: object({ items: { type: 'array', items: { $ref: '#/components/schemas/WecomNoticeView' }, maxItems: 100 },
    hasMore: { type: 'boolean' } }),
  WecomNoticePreparation: object({ expectedStreamVersion: { type: 'integer', const: 0 }, expectedGoalVersion: version, digest }),
  WecomNoticeDecision: object({ ...noticeCommand, decision: { type: 'string', enum: ['approve_once', 'deny'] } }),
  WecomNoticeReconciliation: object(noticeCommand),
  WecomNoticeResult: object({ ...noticeIdentity, streamVersion: version }),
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
