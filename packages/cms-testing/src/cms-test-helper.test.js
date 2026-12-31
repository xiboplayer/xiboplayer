// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CmsTestHelper } from './cms-test-helper.js';

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * The layout part of the CMS API, in memory: a new layout is a parent with a
 * draft, publishing removes the parent and leaves the draft as the layout.
 */
function fakeCms() {
  const layouts = new Map(); // layoutId → parentId (null for a parent)
  const cms = { layouts, answerPublish: () => new Response(null, { status: 204 }) };
  let nextId = 100;

  const removeLayout = (id) => {
    if (!layouts.has(id)) return json({ message: 'Layout not found' }, 404);
    if (layouts.get(id) !== null) return json({ message: 'Cannot delete Layout from its Draft' }, 422);
    for (const [child, parent] of layouts) if (parent === id) layouts.delete(child);
    layouts.delete(id);
    return new Response(null, { status: 204 });
  };

  cms.fetch = async (input, { method = 'GET' } = {}) => {
    const url = new URL(input);
    const path = url.pathname.replace('/api', '');
    const id = Number(path.split('/').pop());

    if (path === '/authorize/access_token') return json({ access_token: 't', expires_in: 3600 });
    if (path === '/resolution') return json([{ resolutionId: 9, width: 1920, height: 1080 }]);
    if (path === '/layout' && method === 'POST') {
      const parentId = nextId++;
      layouts.set(parentId, null);
      layouts.set(nextId++, parentId);
      return json({ layoutId: parentId });
    }
    if (path === '/layout' && method === 'GET') {
      const parentId = Number(url.searchParams.get('parentId'));
      return json([...layouts].filter(([, p]) => p === parentId).map(([layoutId]) => ({ layoutId })));
    }
    if (path.startsWith('/layout/publish/')) {
      const draftId = [...layouts].find(([, parent]) => parent === id)?.[0];
      if (!draftId) return json({ message: 'Layout not found' }, 404);
      layouts.set(draftId, null);
      layouts.delete(id);
      return cms.answerPublish();
    }
    if (path.startsWith('/layout/') && method === 'DELETE') return removeLayout(id);
    if (path.startsWith('/region/')) return json({ regionId: 1, regionPlaylist: { playlistId: 2 } });
    if (path.startsWith('/playlist/widget/')) return json({ widgetId: 3 });
    throw new Error(`Unexpected request: ${method} ${path}`);
  };
  return cms;
}

describe('CmsTestHelper', () => {
  let cms;
  let helper;

  beforeEach(async () => {
    cms = fakeCms();
    vi.stubGlobal('fetch', vi.fn(cms.fetch));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    helper = new CmsTestHelper({ cmsUrl: 'https://cms.example.com', clientId: 'id', clientSecret: 'secret' });
    await helper.setup();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('teardown() leaves no layout on the CMS', () => {
    it('that was never published', async () => {
      await helper.createSimpleLayout({ name: 'Draft', publish: false });
      expect(cms.layouts.size).toBe(2);

      await helper.teardown();
      expect([...cms.layouts.keys()]).toEqual([]);
    });

    it('that was published on creation', async () => {
      const { layoutId } = await helper.createSimpleLayout({ name: 'Published' });
      const multi = await helper.createMultiRegionLayout({ name: 'Multi', regions: [{ widgetType: 'text' }] });
      expect([...cms.layouts.keys()]).toEqual([layoutId, multi.layoutId]);

      await helper.teardown();
      expect([...cms.layouts.keys()]).toEqual([]);
      expect(console.warn).not.toHaveBeenCalled();
    });

    it('that was published afterwards', async () => {
      const { layoutId, draftId } = await helper.createSimpleLayout({ name: 'Later', publish: false });
      await helper.publishLayout(layoutId, draftId);
      expect([...cms.layouts.keys()]).toEqual([draftId]);

      await helper.teardown();
      expect([...cms.layouts.keys()]).toEqual([]);
      expect(console.warn).not.toHaveBeenCalled();
    });

    it('when the CMS publishes but answers with an error', async () => {
      const { layoutId, draftId } = await helper.createSimpleLayout({ name: 'Timeout', publish: false });
      cms.answerPublish = () => json({ message: 'Gateway Timeout' }, 504);
      await expect(helper.publishLayout(layoutId, draftId)).rejects.toThrow('504');
      expect([...cms.layouts.keys()]).toEqual([draftId]);

      await helper.teardown();
      expect([...cms.layouts.keys()]).toEqual([]);
    });

    it('when the CMS refuses to publish', async () => {
      const { layoutId, draftId } = await helper.createSimpleLayout({ name: 'Refused', publish: false });
      vi.spyOn(helper.api, 'publishLayout').mockRejectedValue(new Error('refused'));
      await expect(helper.publishLayout(layoutId, draftId)).rejects.toThrow('refused');

      await helper.teardown();
      expect([...cms.layouts.keys()]).toEqual([]);
    });
  });

  it('scheduleOnTestDisplay() creates a campaign event', async () => {
    helper.testDisplayGroup = 7;
    fetch.mockResolvedValue(json({ eventId: 55 }));

    expect(await helper.scheduleOnTestDisplay(20)).toBe(55);

    const [url, { method, body }] = fetch.mock.lastCall;
    expect([method, url]).toEqual(['POST', 'https://cms.example.com/api/schedule']);
    expect(body.get('eventTypeId')).toBe('5');
    expect(body.get('campaignId')).toBe('20');
    expect(body.getAll('displayGroupIds[]')).toEqual(['7']);
  });

  it('scheduleOnTestDisplay() uses the configured group and tracks the event of a wrapped answer', async () => {
    helper = new CmsTestHelper({ cmsUrl: 'https://cms.example.com', testDisplayGroupId: '4' });
    helper.api.accessToken = 't';
    helper.api.tokenExpiry = Infinity;
    fetch.mockResolvedValue(json({ id: 55, data: { eventId: 55 } }, 201));

    expect(await helper.scheduleOnTestDisplay(20)).toBe(55);

    expect(fetch.mock.lastCall[1].body.getAll('displayGroupIds[]')).toEqual(['4']);
    expect(helper.trackedResources).toEqual([{ type: 'schedule', id: 55, label: undefined }]);
  });
});
