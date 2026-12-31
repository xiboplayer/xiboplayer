// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Renewal of the layout that is playing when its content changes in the CMS.
 *
 * A layout keeps its number when somebody adds or removes content in one of
 * its playlists: only its XLF is new. The new version is shown when the layout
 * starts again, or at once with the display setting `expireModifiedLayouts`,
 * but never before all its files are here.
 */

import { createLogger } from '@xiboplayer/utils';

const log = createLogger('PWA');

export interface LayoutRenewalDeps {
  /** Number of the layout that is playing, or null */
  currentLayoutId: () => number | null;
  /** XLF that was downloaded last, or null */
  readXlf: (layoutId: number) => Promise<string | null>;
  /** Is this XLF another one than the one that is playing? */
  isChanged: (layoutId: number, xlf: string) => boolean;
  /** Are all the files of this XLF here? */
  isReady: (xlf: string, layoutId: number) => Promise<boolean>;
  render: (xlf: string, layoutId: number) => Promise<unknown>;
  /** Display setting `expireModifiedLayouts` */
  immediately: () => boolean;
}

export class LayoutRenewal {
  private running: { layoutId: number; result: Promise<boolean> } | null = null;

  constructor(private readonly deps: LayoutRenewalDeps) {}

  /**
   * Put the new version of the layout on the screen, if there is one.
   * @returns false when the same version has to go on
   */
  renew(layoutId: number): Promise<boolean> {
    if (this.running?.layoutId === layoutId) return this.running.result;

    const running = { layoutId, result: this.show(layoutId) };
    this.running = running;
    return running.result.finally(() => {
      if (this.running === running) this.running = null;
    });
  }

  /** To be called when files have arrived */
  async check(): Promise<boolean> {
    const layoutId = this.deps.currentLayoutId();
    return layoutId !== null && this.deps.immediately() ? this.renew(layoutId) : false;
  }

  /** The XLF of the new version of the layout, if there is one and its files are here */
  async find(layoutId: number): Promise<string | null> {
    const { readXlf, isChanged, isReady } = this.deps;
    const xlf = await readXlf(layoutId);
    if (!xlf || !isChanged(layoutId, xlf)) return null;
    if (await isReady(xlf, layoutId)) return xlf;
    log.info(`Layout ${layoutId} has changed, waiting for its files`);
    return null;
  }

  private async show(layoutId: number): Promise<boolean> {
    try {
      const xlf = await this.find(layoutId);
      if (!xlf) return false;
      log.info(`Layout ${layoutId} has changed, showing the new version`);
      await this.deps.render(xlf, layoutId);
      return true;
    } catch (error) {
      log.warn(`Failed to show the new version of layout ${layoutId}, keeping the old one:`, error);
      return false;
    }
  }
}
