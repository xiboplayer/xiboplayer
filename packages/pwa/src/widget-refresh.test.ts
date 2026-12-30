// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { refreshWidgetHtml, stampWidgetHtml } from './widget-refresh.js';

describe('refreshWidgetHtml', () => {
  let stored: Map<string, string>;
  let deps: any;
  const resource = (updated: number | null) =>
    ({ type: 'resource', id: '30', layoutid: '10', regionid: '20', mediaid: '30', updated });

  beforeEach(() => {
    document.body.innerHTML = `
      <iframe id="shown" src="/player/api/v2/widgets/10/20/30"></iframe>
      <iframe id="other" src="/player/api/v2/widgets/110/20/30"></iframe>`;
    stored = new Map();
    deps = {
      read: async (key: string) => stored.get(key) ?? null,
      fetchHtml: vi.fn(async () => '<p>new data</p>'),
      save: vi.fn(async (_l: string, _r: string, _w: string, html: string) => { stored.set('10/20/30', html); }),
      reload: vi.fn(),
    };
  });

  it('fetches the widget again when the CMS has newer data, and reloads it', async () => {
    stored.set('10/20/30', stampWidgetHtml('<p>old data</p>', 100));

    await refreshWidgetHtml([resource(200)], deps);

    expect(deps.fetchHtml).toHaveBeenCalledWith('10', '20', '30');
    expect(stored.get('10/20/30')).toContain('new data');
    expect(deps.reload.mock.calls.map(([frame]: any) => frame.id)).toEqual(['shown']);

    // The next collect finds it up to date, also after a restart
    await refreshWidgetHtml([resource(200)], deps);
    expect(deps.fetchHtml).toHaveBeenCalledTimes(1);
  });

  it('refreshes a copy stored before dates were recorded', async () => {
    stored.set('10/20/30', '<p>old data</p>');
    await refreshWidgetHtml([resource(200)], deps);
    expect(deps.fetchHtml).toHaveBeenCalledTimes(1);
  });

  it('leaves alone widgets not stored yet, without a date, and other files', async () => {
    await refreshWidgetHtml([resource(200)], deps);
    stored.set('10/20/30', '<p>data</p>');
    await refreshWidgetHtml([resource(null), { ...resource(200), type: 'media' }], deps);
    expect(deps.fetchHtml).not.toHaveBeenCalled();
  });

  it('keeps the old copy when the CMS does not answer', async () => {
    const old = stampWidgetHtml('<p>old data</p>', 100);
    stored.set('10/20/30', old);
    deps.fetchHtml.mockRejectedValue(new Error('offline'));

    await refreshWidgetHtml([resource(200)], deps);

    expect(stored.get('10/20/30')).toBe(old);
    expect(deps.reload).not.toHaveBeenCalled();
  });
});
