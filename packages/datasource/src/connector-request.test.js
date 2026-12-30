// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { connectorRequest } from './connector-request.js';

describe('connectorRequest', () => {
  let relay; // answer of the local server: [status, body]
  let calls;
  const fetch = vi.fn(async (url, options) => {
    calls.push([String(url), options]);
    if (String(url) === '/data-connector/request') {
      if (!relay) throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify(relay[1]), { status: relay[0] });
    }
    return new Response('{"direct":true}', { status: 201 });
  });
  const ask = (request) => connectorRequest(request, { script: 'dataSet_3.js', fetch, page: 'http://localhost:8765' });

  beforeEach(() => {
    calls = [];
    relay = [200, { status: 200, body: '{"free":3}' }];
  });

  it('goes through the local server', async () => {
    expect(await ask({ url: 'https://api.example.com/rooms' })).toEqual({ status: 200, body: '{"free":3}' });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0][1].body)).toEqual({
      script: 'dataSet_3.js', url: 'https://api.example.com/rooms', method: 'GET', headers: {},
    });
  });

  it('takes headers and data as the CMS documents them', async () => {
    await ask({
      url: 'https://api.example.com/', type: 'post', headers: [{ key: 'X-Key', value: 'k' }], data: { floor: 2 },
    });
    expect(JSON.parse(calls[0][1].body)).toMatchObject({
      method: 'POST', headers: { 'X-Key': 'k', 'Content-Type': 'application/json' }, body: '{"floor":2}',
    });
    await ask({ url: 'https://api.example.com/', type: 'PUT', headers: { 'content-type': 'text/csv' }, data: 'a,b' });
    expect(JSON.parse(calls[1][1].body)).toMatchObject({ headers: { 'content-type': 'text/csv' }, body: 'a,b' });
  });

  it('puts the data of a GET in the address', async () => {
    await ask({ url: 'https://api.example.com/rooms?a=1', data: { floor: 2, q: 'x y' } });
    const { url, body } = JSON.parse(calls[0][1].body);
    expect(url).toBe('https://api.example.com/rooms?a=1&floor=2&q=x+y');
    expect(body).toBeUndefined();
  });

  it('asks directly, as the browser allows, when the local server does not do it', async () => {
    for (const answer of [[403, {}], [404, {}], null]) {
      relay = answer;
      calls = [];
      expect(await ask({ url: 'https://api.example.com/rooms' })).toEqual({ status: 201, body: '{"direct":true}' });
      expect(calls[1][0]).toBe('https://api.example.com/rooms');
      expect(calls[1][1]).toMatchObject({ method: 'GET', credentials: 'omit' });
    }
  });

  it('does not ask twice when the server did not answer', async () => {
    relay = [502, { error: 'The server did not answer (ECONNREFUSED)' }];
    await expect(ask({ url: 'https://api.example.com/', type: 'POST', data: 'x' })).rejects.toThrow('ECONNREFUSED');
    expect(calls).toHaveLength(1);
  });

  it('gives a script no way into the player', async () => {
    for (const url of ['/config', 'http://localhost:8765/config', 'http://127.0.0.1:8765/config', 'http://[::1]:8765/',
      'file:///etc/passwd', 'javascript:1', undefined]) {
      await expect(ask({ url })).rejects.toThrow(/address/);
    }
    expect(calls).toEqual([]);
  });

  it('allows a service on another port of this computer', async () => {
    await ask({ url: 'http://localhost:3000/queue' });
    expect(calls).toHaveLength(1);
  });
});
