// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
//
// When a collection asks for downloads, and when it asks again.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PlayerCore } from './player-core.js';

const SCHEDULE = { default: '0', layouts: [{ file: '100.xlf', scheduleid: '1' }], campaigns: [] };
const FILES = [{ id: '1', type: 'media', path: '/player/api/v2/media/file/1.png', saveAs: '1.png' }];
let core, xmds, downloads, windowOpen;

beforeEach(() => {
  windowOpen = true;
  xmds = {
    registerDisplay: vi.fn(async () => ({ code: 'READY', checkRf: 'A', checkSchedule: 'B', settings: { collectInterval: '300' } })),
    requiredFiles: vi.fn(async () => ({ files: FILES, purge: [] })),
    schedule: vi.fn(async () => SCHEDULE),
    notifyStatus: vi.fn(async () => {}),
    mediaInventory: vi.fn(async () => {}),
    blackList: vi.fn(async () => true),
  };
  core = new PlayerCore({
    config: { cmsUrl: 'https://cms.example.com', hardwareKey: 'h', serverKey: 's' },
    xmds,
    cache: { get: async () => null, has: async () => false, list: async () => [] },
    schedule: {
      setSchedule: vi.fn(), getCurrentLayouts: () => ['100.xlf'], getDependantsMap: () => new Map(),
      getDataConnectors: () => [], findActionByTrigger: () => null, isSyncEvent: () => false,
      getScheduleQueue: () => ({ queue: [{ layoutId: '100.xlf', duration: 60 }], periodSeconds: 60 }),
      popNextFromQueue: () => ({ layoutId: '100.xlf', duration: 60 }), peekNextInQueue: () => null,
      peekAfterNext: () => null, invalidateQueue: () => {}, getQueuePosition: () => 0, rewindQueue: () => null,
      schedule: { default: '0' },
    },
    renderer: { renderLayout: async () => {}, on: () => {}, cleanup: () => {} },
    xmrWrapper: function () { this.start = async () => {}; this.stop = () => {}; this.isConnected = () => true; },
    displaySettings: {
      applySettings: () => ({ changed: [] }), getCollectInterval: () => 300,
      isInDownloadWindow: () => windowOpen, getNextDownloadWindow: () => null,
    },
  });
  core._offlineCache = { schedule: null, settings: null, requiredFiles: null };
  core._offlineDbReady = Promise.resolve();
  downloads = vi.fn();
  core.on('download-request', downloads);
});
afterEach(() => core.cleanup());

describe('download requests', () => {
  it('are made once while nothing changes', async () => {
    for (let i = 0; i < 3; i++) await core.collect();
    expect(downloads).toHaveBeenCalledTimes(1);
    expect(xmds.requiredFiles).toHaveBeenCalledTimes(1);
  });

  it('are made after a collection that failed halfway', async () => {
    xmds.schedule.mockRejectedValueOnce(new Error('network'));
    await core.collect().catch(() => {});
    expect(downloads).not.toHaveBeenCalled();
    await core.collect();
    expect(downloads).toHaveBeenCalledTimes(1);
  });

  it('wait for the download window and are then made with a fresh list', async () => {
    windowOpen = false;
    for (let i = 0; i < 3; i++) await core.collect();
    expect(downloads).not.toHaveBeenCalled();
    expect(xmds.requiredFiles).toHaveBeenCalledTimes(1);

    windowOpen = true;
    for (let i = 0; i < 3; i++) await core.collect();
    expect(downloads).toHaveBeenCalledTimes(1);
    expect(xmds.requiredFiles).toHaveBeenCalledTimes(2);
  });

  it('are repeated after a failed download, without forgetting broken layouts', async () => {
    await core.collect();
    const reset = vi.spyOn(core, 'resetBlacklist');
    core.retryDownloads();
    await core.collect();
    await core.collect();
    expect(downloads).toHaveBeenCalledTimes(2);
    expect(reset).not.toHaveBeenCalled();
  });
});

describe('files the CMS wants deleted', () => {
  const item = (id) => ({ id, storedAs: `${id}.png` });
  let purged;
  beforeEach(() => {
    purged = vi.fn();
    core.on('purge-request', purged);
    xmds.requiredFiles.mockResolvedValue({ files: FILES, purge: [item('7')] });
  });

  it('are deleted once the new schedule is in use', async () => {
    await core.collect();
    expect(purged).toHaveBeenCalledExactlyOnceWith([item('7')]);
    expect(core.schedule.setSchedule).toHaveBeenCalledBefore(purged);
  });

  it('are kept while the old schedule may still need them', async () => {
    xmds.schedule.mockRejectedValueOnce(new Error('network'));
    await core.collect().catch(() => {});
    expect(purged).not.toHaveBeenCalled();
    await core.collect();
    expect(purged).toHaveBeenCalledTimes(1);
  });

  it('are kept when the player still needs them', async () => {
    core.schedule.getDependantsMap = () => new Map([[100, ['8.png']]]);
    xmds.requiredFiles.mockResolvedValue({
      files: [...FILES, { id: '9', type: 'media', saveAs: null, path: '/player/api/v2/media/file/9.png' }],
      purge: [item('1'), item('7'), item('8'), item('9')],
    });
    await core.collect();
    expect(purged).toHaveBeenCalledExactlyOnceWith([item('7')]);
  });
});
