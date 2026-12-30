// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
/**
 * "Transfer to another CMS": the CMS names the address and the key of another
 * CMS in each registration answer, until the transfer is cancelled there.
 *
 * The player stays with its CMS until the new one has accepted it (READY), so
 * it never ends up without one. There is nothing to remember in between: after
 * a power cut the old CMS names the new one again.
 */
import { createLogger } from '@xiboplayer/utils';

const log = createLogger('CmsTransfer');

const FLUSH_TIMEOUT_MS = 5000;
/** The address this page has already moved to, for as long as the player runs */
const MOVED_KEY = 'xibo_cms_moved_to';

type Settings = Record<string, string> | null | undefined;
interface Address { cmsUrl: string; cmsKey: string }

interface CmsTransferOptions {
  /** The player's configuration (Config of @xiboplayer/utils) */
  config: any;
  /** Register this display with the given connection */
  register: (connection: any) => Promise<{ code: string; message?: string; settings?: Settings }>;
  /** Send what the old CMS has not received yet */
  flush: () => Promise<unknown>;
  /** The page comes from the local server, whose configuration file rules at each start */
  localServer: boolean;
  /** Save the configuration in the shell too, if it keeps its own */
  saveShellConfig?: (update: Record<string, string>) => Promise<unknown>;
  /** Start the player again, without the files of the old CMS */
  restart: () => unknown;
}

function isWebAddress(text: string): boolean {
  try { return /^https?:$/.test(new URL(text).protocol); } catch { return false; }
}

/** Start the player again without the files the browser stored: their names repeat in every CMS. */
export async function restartWithoutCaches(): Promise<void> {
  try {
    for (const name of await caches.keys()) await caches.delete(name);
  } catch (error) {
    log.warn('Stored files not deleted:', error);
  }
  window.location.reload();
}

/** The CMS to move to, or null if the settings name none. */
function readNewCms(settings: Settings): Address | null {
  const cmsUrl = (settings?.newCmsAddress ?? settings?.NewCmsAddress ?? '').trim()
    .replace(/\/+$/, '').replace(/\/xmds\.php$/, '').replace(/\/+$/, '');
  const cmsKey = (settings?.newCmsKey ?? settings?.NewCmsKey ?? '').trim();
  return cmsKey && isWebAddress(cmsUrl) ? { cmsUrl, cmsKey } : null;
}

export class CmsTransfer {
  private busy = false;

  constructor(private options: CmsTransferOptions) {}

  /**
   * Move to another CMS if the settings of a registration ask for it.
   * @returns true if the player has moved and starts again
   */
  async check(settings: Settings): Promise<boolean> {
    const next = readNewCms(settings);
    if (!next || this.busy || this.isCurrent(next)) return false;
    if (sessionStorage.getItem(MOVED_KEY) === next.cmsUrl) {
      log.error(`Moved to ${next.cmsUrl}, but the player started with ${this.options.config.cmsUrl} again: is the address set on the command line?`);
      return false;
    }

    this.busy = true;
    try {
      return await this.isAccepted(next) && await this.move(next);
    } catch (error) {
      log.warn(`Staying with ${this.options.config.cmsUrl}:`, error);
      return false;
    } finally {
      this.busy = false;
    }
  }

  private isCurrent({ cmsUrl, cmsKey }: Address): boolean {
    const { config } = this.options;
    return cmsUrl === config.cmsUrl.replace(/\/+$/, '') && cmsKey === config.cmsKey;
  }

  private async isAccepted(next: Address): Promise<boolean> {
    log.info(`The CMS asks to move to ${next.cmsUrl}, registering there`);
    const connection = Object.create(this.options.config, {
      cmsUrl: { value: next.cmsUrl },
      cmsKey: { value: next.cmsKey },
    });
    const { code, message, settings } = await this.options.register(connection);
    if (code !== 'READY') {
      log.info(`${next.cmsUrl} has not accepted this display yet (${code}: ${message || ''}), asking again at the next collection`);
      return false;
    }
    const back = readNewCms(settings);
    if (back && this.isCurrent(back)) {
      log.warn(`${next.cmsUrl} sends this display back to ${back.cmsUrl}: cancel one of the two transfers`);
      return false;
    }
    return true;
  }

  private async move(next: Address): Promise<boolean> {
    const { config, flush, localServer, saveShellConfig, restart } = this.options;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, FLUSH_TIMEOUT_MS); });
    await Promise.race([flush().catch(error => log.warn('Last statistics not sent:', error)), timeout]);
    clearTimeout(timer);

    // The API client is one of the old CMS
    const update = { ...next, displayName: config.displayName, apiClientId: '', apiClientSecret: '' };
    if (localServer) {
      const response = await fetch('/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(update),
      });
      if (!response.ok) throw new Error(`The local server did not save the new CMS (${response.status})`);
      try {
        await saveShellConfig?.(update);
      } catch (error) {
        log.warn('The shell did not save the new CMS:', error);
      }
    }

    const previous = config.data;
    try {
      config.data = { ...previous, ...update };
      config.save();
    } catch (error) {
      // The local server gives the page its configuration at the next start
      if (!localServer) {
        config.data = previous;
        throw error;
      }
      log.warn('The browser did not save the new CMS:', error);
    }

    sessionStorage.setItem(MOVED_KEY, next.cmsUrl);
    log.info(`Moved to ${next.cmsUrl}, starting again`);
    await restart();
    return true;
  }
}
