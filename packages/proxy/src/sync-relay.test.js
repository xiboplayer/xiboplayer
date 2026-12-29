// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Sync relay integration tests
 *
 * Tests the WebSocket sync relay with real HTTP server + WS connections.
 * Verifies group isolation: messages are scoped to the sender's sync group.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'node:http';
import { WebSocket } from 'ws';
import { attachSyncRelay } from './sync-relay.js';

// ── Helpers ──────────────────────────────────────────────────────

/** Create an HTTP server with sync relay, return { server, wss, url } */
function createRelay(options) {
  const server = http.createServer();
  const wss = attachSyncRelay(server, options);

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, wss, url: `ws://127.0.0.1:${port}/sync` });
    });
  });
}

/** Connect a WS client and wait for open */
function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

/** Collect next N messages from a WS client */
function collectMessages(ws, count) {
  const msgs = [];
  return new Promise((resolve) => {
    ws.on('message', (data) => {
      msgs.push(JSON.parse(data));
      if (msgs.length >= count) resolve(msgs);
    });
  });
}

/** Send a JSON message */
function send(ws, msg) {
  ws.send(JSON.stringify(msg));
}

/** Wait for a short tick */
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

// ── Tests ────────────────────────────────────────────────────────

describe('SyncRelay', () => {
  let server;
  let wss;
  const clients = [];

  afterEach(async () => {
    for (const ws of clients) {
      if (ws.readyState <= 1) ws.close();
    }
    clients.length = 0;
    if (wss) wss.close();
    if (server) await new Promise((r) => server.close(r));
  });

  async function setup() {
    const relay = await createRelay();
    server = relay.server;
    wss = relay.wss;
    return relay.url;
  }

  it('should broadcast to all clients without groups (backward compat)', async () => {
    const url = await setup();
    const a = await connect(url);
    const b = await connect(url);
    clients.push(a, b);

    const received = collectMessages(b, 1);
    send(a, { type: 'heartbeat', displayId: 'a' });

    const [msg] = await received;
    expect(msg.type).toBe('heartbeat');
    expect(msg.displayId).toBe('a');
  });

  it('should not echo messages back to sender', async () => {
    const url = await setup();
    const a = await connect(url);
    clients.push(a);

    let received = false;
    a.on('message', () => { received = true; });

    send(a, { type: 'heartbeat', displayId: 'a' });
    await tick();

    expect(received).toBe(false);
  });

  it('should isolate messages by sync group', async () => {
    const url = await setup();

    // Group "wall-1": clients a and b
    const a = await connect(url);
    const b = await connect(url);
    // Group "wall-2": client c
    const c = await connect(url);
    clients.push(a, b, c);

    // Join groups
    send(a, { type: 'join', syncGroup: 'wall-1' });
    send(b, { type: 'join', syncGroup: 'wall-1' });
    send(c, { type: 'join', syncGroup: 'wall-2' });
    await tick();

    // Track what c receives
    let cReceived = false;
    c.on('message', () => { cReceived = true; });

    // b should receive a's message
    const bReceived = collectMessages(b, 1);
    send(a, { type: 'layout-change', layoutId: '42', displayId: 'a' });

    const [msg] = await bReceived;
    expect(msg.type).toBe('layout-change');
    expect(msg.layoutId).toBe('42');

    // c should NOT have received anything (different group)
    await tick();
    expect(cReceived).toBe(false);
  });

  it('should not broadcast join messages', async () => {
    const url = await setup();
    const a = await connect(url);
    const b = await connect(url);
    clients.push(a, b);

    let bReceived = false;
    b.on('message', () => { bReceived = true; });

    send(a, { type: 'join', syncGroup: 'wall-1' });
    await tick();

    expect(bReceived).toBe(false);
  });

  it('should clean up group membership on disconnect', async () => {
    const url = await setup();
    const a = await connect(url);
    const b = await connect(url);
    clients.push(a, b);

    send(a, { type: 'join', syncGroup: 'wall-1' });
    send(b, { type: 'join', syncGroup: 'wall-1' });
    await tick();

    // Disconnect a
    a.close();
    await tick(100);

    // b should still be able to send (no crash)
    send(b, { type: 'heartbeat', displayId: 'b' });
    await tick();
  });

  it('should handle multiple groups concurrently', async () => {
    const url = await setup();

    const a1 = await connect(url);
    const a2 = await connect(url);
    const b1 = await connect(url);
    const b2 = await connect(url);
    clients.push(a1, a2, b1, b2);

    send(a1, { type: 'join', syncGroup: 'alpha' });
    send(a2, { type: 'join', syncGroup: 'alpha' });
    send(b1, { type: 'join', syncGroup: 'beta' });
    send(b2, { type: 'join', syncGroup: 'beta' });
    await tick();

    // Send from a1 and b1 simultaneously
    const a2Received = collectMessages(a2, 1);
    const b2Received = collectMessages(b2, 1);

    send(a1, { type: 'heartbeat', displayId: 'a1' });
    send(b1, { type: 'heartbeat', displayId: 'b1' });

    const [msgA] = await a2Received;
    const [msgB] = await b2Received;

    expect(msgA.displayId).toBe('a1');
    expect(msgB.displayId).toBe('b1');
  });

  it('should use default group when syncGroup is empty', async () => {
    const url = await setup();
    const a = await connect(url);
    const b = await connect(url);
    clients.push(a, b);

    // Join with empty syncGroup — should get "default"
    send(a, { type: 'join', syncGroup: '' });
    send(b, { type: 'join', syncGroup: '' });
    await tick();

    const bReceived = collectMessages(b, 1);
    send(a, { type: 'heartbeat', displayId: 'a' });

    const [msg] = await bReceived;
    expect(msg.displayId).toBe('a');
  });

  it('should reject non-/sync upgrade paths', async () => {
    const relay = await createRelay();
    server = relay.server;
    wss = relay.wss;

    const { port } = server.address();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/other`);
    clients.push(ws);

    await new Promise((resolve) => {
      ws.on('error', resolve);
      ws.on('close', resolve);
    });

    expect(ws.readyState).toBeGreaterThanOrEqual(2); // CLOSING or CLOSED
  });

  it('should broadcast group-update with totalDisplays on join', async () => {
    const url = await setup();
    const a = await connect(url);
    clients.push(a);

    // First client joins — should get group-update with totalDisplays=1
    const aUpdate = collectMessages(a, 1);
    send(a, { type: 'join', syncGroup: 'wall', displayId: 'a', topology: { x: 0, y: 0 } });
    const [msg1] = await aUpdate;

    expect(msg1.type).toBe('group-update');
    expect(msg1.totalDisplays).toBe(1);
    expect(msg1.topology).toEqual({ a: { x: 0, y: 0 } });

    // Second client joins — both should get update with totalDisplays=2
    const b = await connect(url);
    clients.push(b);

    const aUpdate2 = collectMessages(a, 1);
    const bUpdate = collectMessages(b, 1);
    send(b, { type: 'join', syncGroup: 'wall', displayId: 'b', topology: { x: 1, y: 0, orientation: 90 } });

    const [msgA] = await aUpdate2;
    const [msgB] = await bUpdate;

    expect(msgA.totalDisplays).toBe(2);
    expect(msgA.topology).toEqual({
      a: { x: 0, y: 0 },
      b: { x: 1, y: 0, orientation: 90 },
    });
    expect(msgB.totalDisplays).toBe(2);
  });

  it('should broadcast group-update on disconnect', async () => {
    const url = await setup();
    const a = await connect(url);
    const b = await connect(url);
    clients.push(a, b);

    // Both join
    send(a, { type: 'join', syncGroup: 'wall', displayId: 'a' });
    send(b, { type: 'join', syncGroup: 'wall', displayId: 'b' });
    // Drain join updates
    await collectMessages(a, 2); // a gets its own join + b's join
    await tick();

    // Disconnect b — a should get update with totalDisplays=1
    const aUpdate = collectMessages(a, 1);
    b.close();
    const [msg] = await aUpdate;

    expect(msg.type).toBe('group-update');
    expect(msg.totalDisplays).toBe(1);
  });

  it('should relay messages that real clients can parse (Buffer data)', async () => {
    // Catches the bug where Node ws delivers Buffer but JSON.parse(Blob) fails.
    // WebSocketTransport.onmessage must handle Buffer/string data.
    const url = await setup();

    const a = await connect(url);
    const b = await connect(url);
    clients.push(a, b);

    send(a, { type: 'join', syncGroup: 'parse-test' });
    send(b, { type: 'join', syncGroup: 'parse-test' });
    await tick();

    // Collect raw message on b — Node's ws gives Buffer by default
    const rawReceived = new Promise((resolve) => {
      b.on('message', (data, isBinary) => {
        // Verify data arrives and is parseable regardless of type
        const str = typeof data === 'string' ? data : data.toString();
        resolve(JSON.parse(str));
      });
    });

    // a sends a layout-change
    send(a, { type: 'layout-change', layoutId: '42', displayId: 'a', showAt: 12345 });

    const msg = await rawReceived;
    expect(msg.type).toBe('layout-change');
    expect(msg.layoutId).toBe('42');
    expect(typeof msg.showAt).toBe('number');
  });

  describe('with a secret', () => {
    it('ignores clients that have not joined with it', async () => {
      const relay = await createRelay({ secret: 'k' });
      server = relay.server;
      const [member, peer, stranger] = await Promise.all([connect(relay.url), connect(relay.url), connect(relay.url)]);
      send(member, { type: 'join', syncGroup: 'g', token: 'k' });
      send(peer, { type: 'join', syncGroup: 'g', token: 'k' });
      await tick();
      const received = { member: [], peer: [], stranger: [] };
      member.on('message', (d) => received.member.push(JSON.parse(d)));
      peer.on('message', (d) => received.peer.push(JSON.parse(d)));
      stranger.on('message', (d) => received.stranger.push(JSON.parse(d)));

      send(stranger, { type: 'layout-change', layoutId: '666' });
      await tick();
      send(member, { type: 'layout-change', layoutId: '1' });
      await tick();

      expect(received).toEqual({ member: [], peer: [{ type: 'layout-change', layoutId: '1' }], stranger: [] });
      for (const ws of [member, peer, stranger]) ws.close();
    });

    it('stops relaying for a client that then sends a wrong token', async () => {
      const relay = await createRelay({ secret: 'k' });
      server = relay.server;
      const [member, bad] = await Promise.all([connect(relay.url), connect(relay.url)]);
      send(member, { type: 'join', syncGroup: 'g', token: 'k' });
      await tick();
      const received = [];
      member.on('message', (d) => received.push(JSON.parse(d)));
      const closed = new Promise((resolve) => { bad.on('close', resolve); });
      send(bad, { type: 'join', syncGroup: 'g', token: 'wrong' });
      send(bad, { type: 'layout-change', layoutId: '666' });
      expect(await closed).toBe(4001);
      await tick();
      expect(received).toEqual([]);
      member.close();
    });
  });

  it.each(['//', '///sync', 'http://[/sync', '*'])('refuses an upgrade for %s and goes on', async (target) => {
    const relay = await createRelay();
    server = relay.server;
    // An error here would be thrown in the server's own event handler
    const socket = { destroy: vi.fn() };
    expect(() => server.emit('upgrade', { url: target, headers: {} }, socket, Buffer.alloc(0))).not.toThrow();
    expect(socket.destroy).toHaveBeenCalled();
    (await connect(relay.url)).close();
  });

  describe('with a broken client', () => {
    // An error in the relay would end this process: vitest reports it as unhandled
    it.each(['null', '7', '"text"', '[]', '[null]', '{"type":'])('ignores the message %s', async (text) => {
      const relay = await createRelay();
      server = relay.server;
      const [bad, peer] = await Promise.all([connect(relay.url), connect(relay.url)]);
      const received = collectMessages(peer, 1);
      bad.send(text);
      send(bad, { type: 'layout-change', layoutId: '1' });
      expect(await received).toEqual([{ type: 'layout-change', layoutId: '1' }]);
      for (const ws of [bad, peer]) ws.close();
    });

    it('drops a client that breaks the protocol or sends too much, and goes on', async () => {
      const relay = await createRelay();
      server = relay.server;
      const closed = (ws) => new Promise((resolve) => { ws.on('error', () => {}); ws.on('close', resolve); });

      const invalid = await connect(relay.url);
      const invalidClosed = closed(invalid);
      invalid._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff])); // not a WebSocket frame
      await invalidClosed;

      const large = await connect(relay.url);
      const largeClosed = closed(large);
      large.send(JSON.stringify({ type: 'x', text: 'x'.repeat(5 * 1024 * 1024) }));
      expect(await largeClosed).toBe(1009);

      // The largest real message: a follower handing over a backlog of 300 log entries
      const [follower, lead] = await Promise.all([connect(relay.url), connect(relay.url)]);
      const received = collectMessages(lead, 1);
      send(follower, { type: 'logs-report', logsXml: 'x'.repeat(300 * 2000) });
      expect((await received)[0].logsXml).toHaveLength(600_000);
      for (const ws of [follower, lead]) ws.close();
    });
  });

  describe('and web pages from elsewhere', () => {
    const open = (url, origin) => new Promise((resolve) => {
      const ws = new WebSocket(url, { headers: origin ? { Origin: origin } : {} });
      ws.on('open', () => { ws.close(); resolve('open'); });
      ws.on('error', () => resolve('refused'));
    });

    it('refuses them when there is no secret to ask for', async () => {
      const relay = await createRelay();
      server = relay.server;
      for (const origin of ['https://other.example', 'http://localhost.other.example', 'null', 'file://', 'x']) {
        expect(await open(relay.url, origin), origin).toBe('refused');
      }
      for (const origin of [undefined, 'http://localhost:8766', 'http://127.0.0.1:8765', 'http://[::1]:8765']) {
        expect(await open(relay.url, origin), String(origin)).toBe('open');
      }
    });

    it('lets followers of other kinds in when they have the secret', async () => {
      const relay = await createRelay({ secret: 'k' });
      server = relay.server;
      // The Android player, and a player page served by the CMS
      for (const origin of ['https://appassets.androidplatform.net', 'http://cms.example.com']) {
        expect(await open(relay.url, origin)).toBe('open');
      }
    });
  });
});
