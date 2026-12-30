// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Refresh of data widgets (RSS, datasets, weather) over SOAP.
 *
 * XMDS v5 puts the data inside the widget HTML. The CMS announces new data
 * with a newer `updated` date on the widget's entry in RequiredFiles.
 */

import { createLogger } from '@xiboplayer/utils';

const log = createLogger('PWA');

const STAMP = /<!-- cms-updated=(\d+) -->/;

/** Record in the stored HTML the CMS date (unix time) of its data */
export function stampWidgetHtml(html: string, updated?: number | null): string {
  return updated ? `${html.replace(STAMP, '')}<!-- cms-updated=${updated} -->` : html;
}

export interface WidgetRefreshDeps {
  /** Stored HTML by `layout/region/widget`, or null */
  read: (key: string) => Promise<string | null>;
  /** GetResource */
  fetchHtml: (layoutId: string, regionId: string, widgetId: string) => Promise<string>;
  save: (layoutId: string, regionId: string, widgetId: string, html: string) => Promise<unknown>;
  reload?: (frame: HTMLIFrameElement) => void;
}

/**
 * Fetch again each stored widget whose data changed in the CMS, and reload it
 * where it is on the page. Widgets not stored yet are fetched with their layout.
 */
export async function refreshWidgetHtml(files: any[], deps: WidgetRefreshDeps): Promise<void> {
  const { read, fetchHtml, save, reload = (frame) => frame.contentWindow?.location.reload() } = deps;

  for (const { type, id, layoutid, regionid, updated } of files) {
    if (type !== 'resource' || !updated) continue;
    const key = `${layoutid}/${regionid}/${id}`;
    try {
      const stored = await read(key);
      if (!stored || Number(stored.match(STAMP)?.[1] ?? 0) >= updated) continue;

      const html = await fetchHtml(layoutid, regionid, id);
      if (!html) continue;
      await save(layoutid, regionid, id, stampWidgetHtml(html, updated));

      for (const frame of document.querySelectorAll('iframe')) {
        if (frame.src.endsWith(`/widgets/${key}`)) reload(frame);
      }
      log.info(`Widget ${id} has new data, refreshed`);
    } catch (error) {
      log.warn(`Failed to refresh widget ${id}, keeping its old data:`, error);
    }
  }
}
