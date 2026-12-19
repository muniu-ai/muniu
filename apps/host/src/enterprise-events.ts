// SPDX-License-Identifier: Apache-2.0
import { createHmac } from 'node:crypto';
import { canonicalJson } from '@mn/contracts';
import { EnterpriseError, equalOpaque, type EnterpriseActor } from '@mn/enterprise-services';
import type { EnterpriseBusinessService } from './enterprise-business.js';

// A bounded EventSource page. Only a refresh hint crosses the wire. Fetching
// the object itself always uses the normal field-filtered read operation.
export async function enterpriseEvents(input: {
  request: Request; url: URL; origin: string; token: string; actor: EnterpriseActor;
  business: EnterpriseBusinessService; headers: Headers; reauthenticate: () => Promise<void>;
}): Promise<Response> {
  const { request, url, origin, actor, token, business, headers } = input;
  const from = request.headers.get('origin');
  if ((from !== null && from !== origin) || request.headers.get('sec-fetch-site') === 'cross-site') {
    throw new EnterpriseError('CSRF_ORIGIN_REJECTED', 403);
  }
  const params = url.searchParams;
  const read = (key: string) => {
    const values = params.getAll(key), value = values[0];
    if (values.length !== 1 || !value || value.length > 200 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value))
      throw new EnterpriseError('INVALID_QUERY', 400);
    return value;
  };
  if (params.size !== 3) throw new EnterpriseError('INVALID_QUERY', 400);
  const workspace = read('workspaceId'), type = read('objectType'), id = read('objectId');
  const scope = JSON.stringify([actor.tenantId, actor.principalId, actor.sessionEpoch, workspace, type, id]);
  const mac = (domain: string, value: string) => createHmac('sha256', token)
    .update(JSON.stringify([domain, scope, value])).digest('base64url');
  const previous = request.headers.get('last-event-id');
  if (previous !== null) {
    const parts = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/u.exec(previous);
    if (!parts || !equalOpaque(parts[2]!, mac('cursor', parts[1]!))) throw new EnterpriseError('EVENT_CURSOR_INVALID', 409);
  }
  const visible = await business.get(actor, workspace, type, id).catch((error: unknown) => {
    if (error instanceof EnterpriseError && [403, 404].includes(error.status)) throw new EnterpriseError('OBJECT_NOT_FOUND', 404);
    throw error;
  });
  await input.reauthenticate();
  // Exclude stream positions and versions: a change to a hidden field alone
  // must not be observable by a reader without that field permission.
  const viewHash = mac('visible', canonicalJson(visible.values));
  const cursor = viewHash + '.' + mac('cursor', viewHash);
  headers.set('Content-Type', 'text/event-stream; charset=utf-8');
  headers.set('Cache-Control', 'private, no-store, no-transform');
  headers.set('Vary', 'Cookie, Origin');
  const page = previous === cursor ? ': unchanged\n\n'
    : 'id: ' + cursor + '\nevent: refresh\ndata: {"changed":true}\n\n';
  return new Response('retry: 5000\n' + page, { headers });
}
