/**
 * XmrClient Tests
 *
 * Tests the native XMR WebSocket client: connection lifecycle,
 * message parsing, TTL checks, generic action dispatch, and reconnection.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { XmrClient } from './xmr-client.js';

// --- Mock WebSocket ---

class MockWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = 0; // CONNECTING
    this._listeners = {};
    this.sentMessages = [];
    MockWebSocket.instances.push(this);
  }

  addEventListener(event, cb) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(cb);
  }

  send(data) {
    this.sentMessages.push(data);
  }

  close() {
    this.readyState = 3; // CLOSED
    this._fire('close', {});
  }

  // Test helpers
  _fire(event, data) {
    (this._listeners[event] || []).forEach(cb => cb(data));
  }

  _open() {
    this.readyState = 1; // OPEN
    this._fire('open', {});
  }

  _message(data) {
    this._fire('message', { data });
  }

  _error() {
    this._fire('error', {});
  }
}

describe('XmrClient', () => {
  let client;
  let originalWebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket;
    client = new XmrClient('test-channel');
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
  });

  function getSocket() {
    return MockWebSocket.instances[MockWebSocket.instances.length - 1];
  }

  describe('start()', () => {
    it('should open WebSocket and send init message on connect', async () => {
      await client.start('wss://xmr.example.com', 'cms-key-123');
      const ws = getSocket();
      ws._open();

      expect(ws.url).toBe('wss://xmr.example.com');
      expect(ws.sentMessages).toHaveLength(1);

      const initMsg = JSON.parse(ws.sentMessages[0]);
      expect(initMsg).toEqual({
        type: 'init',
        key: 'cms-key-123',
        channel: 'test-channel',
      });
    });

    it('should emit connected on WebSocket open', async () => {
      const spy = vi.fn();
      client.on('connected', spy);

      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();

      expect(spy).toHaveBeenCalledTimes(1);
      expect(client.isConnected).toBe(true);
    });

    it('should emit disconnected on WebSocket close', async () => {
      const spy = vi.fn();
      client.on('disconnected', spy);

      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();
      getSocket().close();

      expect(spy).toHaveBeenCalledTimes(1);
      expect(client.isConnected).toBe(false);
    });

    it('should emit error on WebSocket error', async () => {
      const spy = vi.fn();
      client.on('error', spy);

      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._error();

      expect(spy).toHaveBeenCalledWith('error');
    });

    it('should close existing socket when start() called again', async () => {
      await client.start('wss://xmr.example.com', 'cms-key');
      const first = getSocket();
      first._open();

      await client.start('wss://xmr.example.com', 'cms-key');

      expect(first.readyState).toBe(3); // CLOSED
      expect(MockWebSocket.instances).toHaveLength(2);
    });

    it('should ignore late events of a replaced socket', async () => {
      const events = [];
      client.on('connected', () => events.push('connected'));
      client.on('disconnected', () => events.push('disconnected'));
      client.on('collectNow', () => events.push('collectNow'));

      await client.start('wss://xmr.example.com', 'cms-key');
      const first = getSocket();
      first.close = vi.fn(); // a real socket reports the close later
      first._open();
      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();
      expect(events).toEqual(['connected', 'disconnected', 'connected']);

      first._message('{"action":"collectNow"}');
      first._fire('close', {});
      expect(client.isConnected).toBe(true);
      expect(events).toEqual(['connected', 'disconnected', 'connected']);
    });
  });

  describe('Message handling', () => {
    beforeEach(async () => {
      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();
    });

    it('should handle heartbeat "H" without emitting action', () => {
      const spy = vi.fn();
      client.on('collectNow', spy);

      const before = client.lastMessageAt;
      vi.advanceTimersByTime(1000);
      getSocket()._message('H');

      expect(client.lastMessageAt).toBeGreaterThan(before);
      expect(spy).not.toHaveBeenCalled();
    });

    it('should emit action name with full message for valid JSON', () => {
      const spy = vi.fn();
      client.on('collectNow', spy);

      const msg = {
        action: 'collectNow',
        createdDt: new Date().toISOString(),
        ttl: 300,
      };
      getSocket()._message(JSON.stringify(msg));

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(msg);
    });

    it('should not emit expired messages (TTL check)', () => {
      const spy = vi.fn();
      client.on('collectNow', spy);

      const msg = {
        action: 'collectNow',
        createdDt: new Date(Date.now() - 600_000).toISOString(), // 10 min ago
        ttl: 300, // 5 min TTL → expired
      };
      getSocket()._message(JSON.stringify(msg));

      expect(spy).not.toHaveBeenCalled();
    });

    it('should log expired messages, so a wrong player clock can be noticed', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      getSocket()._message(JSON.stringify({
        action: 'collectNow',
        createdDt: new Date(Date.now() - 180_000).toISOString(),
        ttl: '120',
      }));
      expect(warn.mock.calls.flat().join(' ')).toMatch(/collectNow.*180s/);
      warn.mockRestore();
    });

    it('should emit messages without TTL fields (no expiry check)', () => {
      const spy = vi.fn();
      client.on('collectNow', spy);

      const msg = { action: 'collectNow' };
      getSocket()._message(JSON.stringify(msg));

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('should dispatch any unknown action generically (no hardcoded list)', () => {
      const spy = vi.fn();
      client.on('someFutureAction', spy);

      const msg = {
        action: 'someFutureAction',
        createdDt: new Date().toISOString(),
        ttl: 300,
        customField: 'hello',
      };
      getSocket()._message(JSON.stringify(msg));

      expect(spy).toHaveBeenCalledWith(msg);
    });

    it('should dispatch commandAction with full message including commandCode', () => {
      const spy = vi.fn();
      client.on('commandAction', spy);

      const msg = {
        action: 'commandAction',
        commandCode: 'collectNow',
        createdDt: new Date().toISOString(),
        ttl: 300,
      };
      getSocket()._message(JSON.stringify(msg));

      expect(spy).toHaveBeenCalledWith(msg);
      expect(spy.mock.calls[0][0].commandCode).toBe('collectNow');
    });

    it('should ignore messages without action field', () => {
      const spy = vi.fn();
      client.on('collectNow', spy);

      getSocket()._message(JSON.stringify({ data: 'no action' }));

      expect(spy).not.toHaveBeenCalled();
    });

    it('should handle malformed JSON gracefully', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // Should not throw — malformed JSON is handled gracefully
      expect(() => getSocket()._message('not-json{{{')).not.toThrow();

      warnSpy.mockRestore();
    });
  });

  describe('isActive()', () => {
    it('should return true when connected and recent message', async () => {
      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();

      expect(client.isActive()).toBe(true);
    });

    it('should return false after three missed heartbeats (one every 30s)', async () => {
      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();

      vi.advanceTimersByTime(85_000);
      expect(client.isActive()).toBe(true);

      vi.advanceTimersByTime(10_000);
      expect(client.isActive()).toBe(false);
    });

    it('should return false when not connected', () => {
      expect(client.isActive()).toBe(false);
    });
  });

  describe('Reconnect interval', () => {
    it('should replace a silent connection within two minutes', async () => {
      const disconnected = vi.fn();
      client.on('disconnected', disconnected);
      await client.init();
      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open(); // then the router restarts: no close event, no heartbeat

      vi.advanceTimersByTime(120_000);

      expect(MockWebSocket.instances.length).toBeGreaterThan(1);
      expect(disconnected).toHaveBeenCalledTimes(1);
    });

    it('should keep a connection that gets heartbeats', async () => {
      await client.init();
      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();

      for (let i = 0; i < 20; i++) {
        vi.advanceTimersByTime(30_000);
        getSocket()._message('H');
      }

      expect(MockWebSocket.instances).toHaveLength(1);
    });

    it('should wait longer after each failure, and less again once connected', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(1);
      await client.init();
      await client.start('wss://xmr.example.com', 'cms-key');

      const attemptsIn = (ms) => {
        let attempts = 0;
        for (let t = 0; t < ms; t += 1000) {
          const before = MockWebSocket.instances.length;
          vi.advanceTimersByTime(1000);
          if (MockWebSocket.instances.length > before) {
            attempts++;
            getSocket().close(); // relay still down
          }
        }
        return attempts;
      };
      getSocket().close();
      const firstHour = attemptsIn(3600_000);
      expect(firstHour).toBeGreaterThanOrEqual(12); // at least every 5 minutes
      expect(firstHour).toBeLessThan(20); // a fixed 60s would be 60

      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();
      getSocket()._message('H');
      getSocket().close();
      expect(attemptsIn(45_000)).toBe(1);
      Math.random.mockRestore();
    });

    it('should spread the reconnections of many players', async () => {
      const waits = [];
      for (const random of [0, 0.9]) {
        vi.spyOn(Math, 'random').mockReturnValue(random);
        const player = new XmrClient('ch');
        await player.init();
        await player.start('wss://xmr.example.com', 'cms-key');
        const socket = getSocket();
        socket._open();
        socket._message('H');
        socket.close();
        let seconds = 0;
        while (getSocket() === socket) { vi.advanceTimersByTime(1000); seconds++; }
        waits.push(seconds);
        await player.stop();
        Math.random.mockRestore();
      }
      expect(waits[1]).toBeGreaterThan(waits[0]);
    });

    it('should not reconnect if stop() was called', async () => {
      await client.init();
      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();

      await client.stop();
      const instancesAfterStop = MockWebSocket.instances.length;

      vi.advanceTimersByTime(120_000);

      expect(MockWebSocket.instances.length).toBe(instancesAfterStop);
    });
  });

  describe('stop()', () => {
    it('should close socket and clear interval', async () => {
      await client.init();
      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();

      await client.stop();

      expect(client.socket).toBeNull();
      expect(client.isConnected).toBe(false);
      expect(client._interval).toBeNull();
    });

    it('should be safe to call when not started', async () => {
      await expect(client.stop()).resolves.not.toThrow();
    });
  });

  describe('on() / emit()', () => {
    it('should support multiple listeners per event', () => {
      const spy1 = vi.fn();
      const spy2 = vi.fn();
      client.on('test', spy1);
      client.on('test', spy2);

      client.emit('test', 'data');

      expect(spy1).toHaveBeenCalledWith('data');
      expect(spy2).toHaveBeenCalledWith('data');
    });

    it('should return unsubscribe function', () => {
      const spy = vi.fn();
      const unsub = client.on('test', spy);

      client.emit('test');
      expect(spy).toHaveBeenCalledTimes(1);

      unsub();
      client.emit('test');
      expect(spy).toHaveBeenCalledTimes(1); // not called again
    });

    it('should not throw when emitting with no listeners', () => {
      expect(() => client.emit('nonexistent', 'data')).not.toThrow();
    });

    it('should catch and log listener errors without breaking other listeners', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const badListener = vi.fn(() => { throw new Error('boom'); });
      const goodListener = vi.fn();

      client.on('test', badListener);
      client.on('test', goodListener);

      // Bad listener throws but good listener should still be called
      client.emit('test', 'data');

      expect(badListener).toHaveBeenCalled();
      expect(goodListener).toHaveBeenCalledWith('data');
      warnSpy.mockRestore();
    });
  });

  describe('what the player sends', () => {
    it('sends only the init message, whatever arrives: the CMS closes the connection on anything else', async () => {
      await client.start('wss://xmr.example.com', 'cms-key');
      getSocket()._open();

      getSocket()._message('H');
      getSocket()._message(JSON.stringify({ action: 'collectNow', createdDt: new Date().toISOString(), ttl: 120 }));
      getSocket()._message('not json');
      await vi.advanceTimersByTimeAsync(60000);

      expect(getSocket().sentMessages.map(m => JSON.parse(m).type)).toEqual(['init']);
    });
  });
});
