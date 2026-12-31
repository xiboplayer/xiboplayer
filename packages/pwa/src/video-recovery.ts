// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Recovery of a video that stopped with an error.
 *
 * Its file can have several GB and the CMS may be out of reach, so a complete
 * file is kept and played on; `VideoErrorHistory` says when it is suspect.
 */

import { createLogger } from '@xiboplayer/utils';
import { VideoErrorHistory } from './video-error-history.js';

const log = createLogger('PWA');

/** MediaError codes that can come from the content of the file */
const DATA_ERRORS = [3 /* MEDIA_ERR_DECODE */, 4 /* MEDIA_ERR_SRC_NOT_SUPPORTED */];
/** The graphics process of the browser needs a moment to start again */
const RELOAD_DELAY_MS = 1000;

export interface VideoError {
  storedAs: string;
  video: HTMLVideoElement;
  errorCode?: number;
  currentTime: number;
  layoutId?: number | null;
}

export interface VideoRecoveryDeps {
  /** Which chunks of a file are not on the disk */
  missingChunks: (file: string) => Promise<number[]>;
  /** Download the missing chunks of a file, keep the others */
  downloadMissing: (file: string) => Promise<void>;
  /** Can a file be downloaded now? */
  canDownload: () => Promise<boolean>;
  /** Delete a file and download it again */
  downloadAgain: (file: string, layoutId?: number | null) => Promise<void>;
  /** Load a video that failed again and go on from there, if it is still shown */
  reload: (video: HTMLVideoElement, from: number) => void;
}

export class VideoRecovery {
  private readonly history = new VideoErrorHistory();

  constructor(private readonly deps: VideoRecoveryDeps) {}

  async failed({ storedAs: file, video, errorCode, currentTime, layoutId }: VideoError): Promise<void> {
    const now = Date.now();
    let missing: number[] | null = null;
    try {
      missing = await this.deps.missingChunks(file);
    } catch (err: any) {
      log.warn(`Video ${file}: cannot check the file:`, err.message);
    }

    if (missing?.length) {
      log.warn(`Video ${file}: ${missing.length} missing chunks (${missing.join(', ')}), re-downloading`);
      await this.deps.downloadMissing(file).catch((err: any) => {
        log.error(`Failed to re-download ${file}:`, err.message);
      });
      return;
    }

    const isDataError = missing !== null && DATA_ERRORS.includes(errorCode ?? 0);
    const place = `${currentTime.toFixed(1)}s`;
    switch (this.history.failed(file, video, { place: currentTime, isDataError, now })) {
      case 'reload':
        log.warn(`Video ${file}: failed at ${place}, loading it again`);
        setTimeout(() => this.deps.reload(video, currentTime), RELOAD_DELAY_MS);
        break;
      case 'redownload':
        await this.redownload(file, place, layoutId);
        break;
      case 'give-up':
        log.error(`Video ${file}: the new copy fails at ${place} as well, keeping it: check the file in the CMS`);
        break;
      default:
        log.info(`Video ${file}: failed again at ${place}, waiting for its next turn`);
    }
  }

  /** A video has played up to here */
  played(file: string, video: HTMLVideoElement, currentTime: number, hasEnded = false): void {
    this.history.played(file, video, currentTime, hasEnded);
  }

  /** A file has been downloaded */
  downloaded(file: string): void {
    this.history.downloaded(file);
  }

  private async redownload(file: string, place: string, layoutId?: number | null): Promise<void> {
    if (!await this.deps.canDownload().catch(() => false)) {
      log.warn(`Video ${file}: fails at ${place}, but it cannot be downloaded now: keeping it`);
      return;
    }
    log.warn(`Video ${file}: fails at ${place} each time, deleting it for re-download`);
    this.history.redownloading(file);
    try {
      await this.deps.downloadAgain(file, layoutId);
    } catch (err: any) {
      log.error(`Failed to re-download ${file}:`, err.message);
      this.history.forget(file);
    }
  }
}
