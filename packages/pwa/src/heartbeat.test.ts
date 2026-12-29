// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Tests for startHeartbeat
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { startHeartbeat, HEARTBEAT_INTERVAL_MS } from './heartbeat.js';

const LOCAL = 'http://localhost:8766/player/';

describe('startHeartbeat', () => {
  let fetchMock: any;
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn(async () => ({ status: 204 }));
    global.fetch = fetchMock;
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });
  const wait = (beats: number) => vi.advanceTimersByTimeAsync(beats * HEARTBEAT_INTERVAL_MS);

  it('tells the local server at once and then every 30 seconds', async () => {
    stop = startHeartbeat(LOCAL);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/heartbeat', { method: 'POST' });
    expect(HEARTBEAT_INTERVAL_MS).toBe(30_000);
    await wait(4);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    stop();
    await wait(4);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it.each(['https://cms.example.com/player/', 'https://localhost/player/', 'file:///player/index.html', 'chrome-extension://abc/player.html'])(
    'does nothing on %s', async (address) => {
      stop = startHeartbeat(address);
      await wait(2);
      expect(fetchMock).not.toHaveBeenCalled();
    });

  it('stops when the server does not know heartbeats', async () => {
    fetchMock.mockResolvedValue({ status: 404 });
    stop = startHeartbeat(LOCAL);
    await wait(3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('goes on through errors', async () => {
    fetchMock.mockRejectedValueOnce(new Error('not up yet')).mockResolvedValueOnce({ status: 204 })
      .mockResolvedValueOnce({ status: 500 }).mockRejectedValueOnce(new Error('restarting'));
    stop = startHeartbeat(LOCAL);
    await wait(5);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});
