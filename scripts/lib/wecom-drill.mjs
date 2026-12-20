// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { EnterpriseIdentityService } from '@mn/enterprise-services';
import { createEnterpriseEventRepository } from '../../apps/host/dist/enterprise-event-repository.js';
import { EnterpriseOperatingService } from '../../apps/host/dist/enterprise-operating.js';
import { EnterpriseWecomRegistry, WECOM_CONNECTION_JOB_KIND } from '../../apps/host/dist/enterprise-wecom-registry.js';
import { EnterpriseWecomIngress, WECOM_INGRESS } from '../../apps/host/dist/enterprise-wecom-ingress.js';
import { connectWecom } from '../../apps/host/dist/enterprise-wecom-transport.js';

// A test peer on IPv4 loopback, with one fixed text callback. No external address, data or credentials.
async function peer(secret, botId) {
  const server = createServer();
  const sockets = new Set();
  let connections = 0, heartbeats = 0, invalid = false;
  server.on('upgrade', (request, socket, head) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => { invalid = true; });
    if (socket.remoteAddress !== '127.0.0.1' || request.url !== '/synthetic') return socket.destroy();
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const send = data => {
      const payload = Buffer.from(JSON.stringify(data));
      const prefix = payload.length < 126 ? [129, payload.length] : [129, 126, payload.length >> 8, payload.length & 255];
      socket.write(Buffer.concat([Buffer.from(prefix), payload]));
    };
    let authenticated = false, buffer = head;
    const consume = bytes => {
      try {
        buffer = Buffer.concat([buffer, bytes]);
        if (buffer.length > 8192) throw new Error();
        while (buffer.length >= 2) {
          if (buffer[0] === 136) return socket.end();
          if (buffer[0] !== 129 || !(buffer[1] & 128)) throw new Error();
          const size = buffer[1] & 127;
          if (size === 127) throw new Error();
          const offset = size === 126 ? 4 : 2;
          if (buffer.length < offset + 4) return;
          const length = size === 126 ? buffer.readUInt16BE(2) : size;
          if (buffer.length < offset + 4 + length) return;
          const mask = buffer.subarray(offset, offset + 4);
          const raw = buffer.subarray(offset + 4, offset + 4 + length);
          buffer = buffer.subarray(offset + 4 + length);
          for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i % 4];
          const frame = JSON.parse(raw.toString('utf8'));
          if (!frame.headers.req_id) throw new Error();
          if (frame.cmd === 'aibot_subscribe' && !authenticated) {
            if (frame.body.bot_id !== botId || frame.body.secret !== secret) throw new Error();
            authenticated = true; connections++;
            send({ headers: frame.headers, errcode: 0 });
            send({ cmd: 'aibot_msg_callback', headers: { req_id: 'unmapped-' + connections },
              body: { aibotid: botId, msgid: 'unmapped-source', chattype: 'group', chatid: 'isolated-group', from: { userid: 'unmapped' },
                msgtype: 'text', text: { content: 'UNVERIFIED_SENDER_PAYLOAD' } } });
            send({ cmd: 'aibot_msg_callback', headers: { req_id: 'wire-' + connections },
              body: { aibotid: botId, msgid: 'same-message', chattype: 'single', from: { userid: 'synthetic-user' },
                msgtype: 'text', text: { content: 'SYNTHETIC_PRIVATE_INBOUND' } } });
          } else if (frame.cmd === 'ping' && authenticated) {
            heartbeats++;
            send({ headers: frame.headers, errcode: 0 });
            socket.end(Buffer.from([136, 2, 3, 232]));
          } else throw new Error();
        }
      } catch { invalid = true; socket.destroy(); }
    };
    socket.on('data', consume);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    open: () => new WebSocket('ws://127.0.0.1:' + server.address().port + '/synthetic'),
    stats() { assert.ok(!invalid); return { connections, heartbeats }; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export async function exerciseWecom({ create, now, advance }) {
  const build = () => {
    const { store, jobs, cas, keyProvider } = create();
    const repository = createEnterpriseEventRepository({ store, cas, keyProvider, allowExecutionEvents: true });
    const identity = new EnterpriseIdentityService({ repository, now });
    const operating = new EnterpriseOperatingService({ store, repository, now });
    const registry = new EnterpriseWecomRegistry({ store, repository, now, bridge: operating.bridge,
      registerSource: (tx, actor, connection) => { operating.registerSourceInTransaction(tx, actor, EnterpriseWecomIngress.source(connection)); } });
    return { identity, registry, store, jobs, operating, ingress: new EnterpriseWecomIngress({ registry, operating }) };
  };
  const first = build(), second = build();
  const provision = async tenantId => {
    const actor = { tenantId, principalId: 'owner', sessionEpoch: 1 };
    await first.identity.provision({ tenantId, name: '合成企业', issuer: 'https://issuer.test/', maxMembers: 5,
      administrator: { id: 'owner', subject: 'owner', displayName: '管理员' } });
    const ws = await first.identity.createWorkspace(actor, 'workspace', { name: '验收主体', mode: 'builtin' });
    return { actor, workspaceId: ws.id };
  };
  const { actor, workspaceId } = await provision('connector-a');
  const other = await provision('connector-b');
  const tenantId = actor.tenantId;
  const config = { id: 'channel', expectedStreamVersion: 0, corpId: 'synthetic-org', botId: 'synthetic-bot',
    credentialRef: 'version-one', enabled: true };
  const connection = await first.registry.configure(actor, workspaceId, 'register', config);
  assert.ok((await second.operating.inspect(actor, workspaceId)).sources.some(s => s.id === first.ingress.source(connection).id));
  await assert.rejects(second.registry.configure(other.actor, other.workspaceId, 'collision', config), { code: 'WECOM_BOT_ALREADY_BOUND' });
  await first.registry.bindMember(actor, workspaceId, config.id, 'bind', { expectedStreamVersion: 0, userId: 'synthetic-user', principalId: 'owner' });
  const claim = async (instance, workerId) => {
    const job = await instance.jobs.claimJob(workerId, now(), { tenantId, kinds: [WECOM_CONNECTION_JOB_KIND] });
    return job && { jobId: job.id, workerId, fencingToken: job.fencingToken,
      configurationVersion: job.payload.configurationVersion, credentialVersion: job.payload.credentialVersion };
  };
  const lease = await claim(first, 'bot-a');
  assert.ok(lease);
  assert.equal(await claim(second, 'bot-b'), undefined);
  const secret = randomBytes(30).toString('hex');
  const channel = await peer(secret, config.botId);
  const session = async (instance, held) => {
    const signal = AbortSignal.timeout(8000);
    await connectWecom({ registry: instance.registry, ingress: instance.ingress, signal, tenantId, workspaceId,
      connectionId: config.id, lease: held, lookup: async scope => {
        assert.equal(scope.credentialRef, 'version-one'); return secret;
      }, open: channel.open, heartbeatMs: 500, timeoutMs: 3000 });
    assert.equal(signal.aborted, false);
  };
  try {
    await session(first, lease);
    await advance();
    const takeover = await claim(second, 'bot-b');
    assert.ok(takeover && takeover.fencingToken > lease.fencingToken);
    await assert.rejects(first.registry.assertLease(tenantId, workspaceId, config.id, lease));
    await session(second, takeover);
    const accepted = await first.store.transact(tenantId, tx => tx.listProjections(WECOM_INGRESS.message));
    const quarantined = await second.store.transact(tenantId, tx => tx.listProjections('wecom.quarantine'));
    assert.equal(quarantined.length, 1);
    assert.ok(!JSON.stringify(quarantined).includes('UNVERIFIED_SENDER_PAYLOAD'));
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].message, 'SYNTHETIC_PRIVATE_INBOUND');
    assert.equal(accepted[0].status, 'needs_scope');
    const state = await second.ingress.connectionState(actor, workspaceId, config.id);
    assert.equal(state.status, 'disconnected');
    assert.equal(state.gaps.length, 2);
    await first.registry.configure(actor, workspaceId, 'rotate', { ...config, expectedStreamVersion: 1, credentialRef: 'version-two' });
    await assert.rejects(second.registry.assertLease(tenantId, workspaceId, config.id, takeover));
    const rotated = await claim(first, 'bot-c');
    assert.equal(rotated.credentialVersion, 2);
    await first.registry.configure(actor, workspaceId, 'disable', { ...config, expectedStreamVersion: 2, credentialRef: 'version-two', enabled: false });
    await assert.rejects(first.registry.assertLease(tenantId, workspaceId, config.id, rotated));
    const events = JSON.stringify(await first.store.readEvents(tenantId, 0, 1000));
    assert.ok(!events.includes('UNVERIFIED_SENDER_PAYLOAD') && !events.includes('SYNTHETIC_PRIVATE_INBOUND') && !events.includes('synthetic-user') && !events.includes(secret));
    return { ...channel.stats(), accepted: accepted.length, quarantined: quarantined.length, syntheticChannel: true };
  } finally { await channel.close(); }
}
