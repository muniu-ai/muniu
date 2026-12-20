// SPDX-License-Identifier: Apache-2.0
import { EnterpriseError } from '@mn/enterprise-services';

export interface WecomTextRequest {
  readonly requestId: string;
  readonly sourceEventId: string;
  readonly corpId: string;
  readonly botId: string;
  readonly userId: string;
  readonly chatType: 'single' | 'group';
  readonly chatId: string;
  readonly message: string;
  readonly sourceOccurredAt?: string;
}
const object = (value: unknown): value is Readonly<Record<string, unknown>> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value && !/[\u0000-\u0020\u007f]/u.test(value);
function invalid(): never { throw new EnterpriseError('WECOM_MESSAGE_INVALID', 400); }

/** Syntax normalization only; the authenticated connector must still check its lease and explicit E1 member mapping. */
export function parseWecomTextRequest(raw: string, binding: { readonly corpId: string; readonly botId: string }): WecomTextRequest {
  if (!identifier(binding.corpId) || !identifier(binding.botId)) throw new EnterpriseError('WECOM_CONNECTION_INVALID', 503);
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > 65536) invalid();
  let frame: unknown;
  try { frame = JSON.parse(raw); } catch { invalid(); }
  if (!object(frame) || frame.cmd !== 'aibot_msg_callback' || !object(frame.headers) || !identifier(frame.headers.req_id) || !object(frame.body)) invalid();
  const body = frame.body;
  if (!identifier(body.msgid) || body.aibotid !== binding.botId || body.corpid !== undefined && body.corpid !== binding.corpId) throw new EnterpriseError('WECOM_MESSAGE_SCOPE_MISMATCH', 403);
  if (body.msgtype !== 'text' || !object(body.text) || typeof body.text.content !== 'string' || !body.text.content.trim() || body.text.content.length > 12000) invalid();
  if (!object(body.from) || !identifier(body.from.userid) || !['single', 'group'].includes(String(body.chattype))) invalid();
  const chatType = body.chattype as 'single' | 'group';
  if (chatType === 'group' && !identifier(body.chatid)) invalid();
  if (chatType === 'single' && body.chatid !== undefined && body.chatid !== body.from.userid) throw new EnterpriseError('WECOM_MESSAGE_SCOPE_MISMATCH', 403);
  let sourceOccurredAt: string | undefined;
  if (body.create_time !== undefined) {
    if (typeof body.create_time !== 'number' || !Number.isSafeInteger(body.create_time) || body.create_time <= 0 || !Number.isSafeInteger(body.create_time * 1000)) invalid();
    const occurred = new Date(body.create_time * 1000); if (!Number.isFinite(occurred.getTime())) invalid(); sourceOccurredAt = occurred.toISOString();
  }
  return {
    requestId: frame.headers.req_id, sourceEventId: body.msgid, corpId: binding.corpId, botId: binding.botId,
    userId: body.from.userid, chatType, chatId: chatType === 'single' ? body.from.userid : body.chatid as string,
    message: body.text.content, ...(sourceOccurredAt ? { sourceOccurredAt } : {}),
  };
}
