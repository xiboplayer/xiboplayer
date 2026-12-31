// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import fetch from 'node-fetch';
import { XiboCmsClient } from './xibo-api-client.js';

vi.mock('node-fetch', () => ({ default: vi.fn() }));

describe('XiboCmsClient', () => {
  it('scheduleEvent() creates a campaign event', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const answer = (body) => new Response(JSON.stringify(body), { status: 200 });
    fetch.mockResolvedValueOnce(answer({ access_token: 't', expires_in: 3600 }));
    fetch.mockResolvedValueOnce(answer({ eventId: 55 }));

    const client = new XiboCmsClient('https://cms.example.com', 'id', 'secret');
    const event = await client.scheduleEvent({ campaignId: 20, displayGroupIds: [7], fromDt: 'a', toDt: 'b' });
    expect(event.eventId).toBe(55);

    const [url, { method, body }] = fetch.mock.lastCall;
    expect([method, url]).toEqual(['POST', 'https://cms.example.com/api/schedule']);
    expect(JSON.parse(body)).toMatchObject({ eventTypeId: 5, campaignId: 20, displayGroupIds: [7] });
  });
});
