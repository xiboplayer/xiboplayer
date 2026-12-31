// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { VideoRecovery } from './video-recovery.js';

const NETWORK = 2;
const DECODE = 3;
const FILM = '12.mp4';

describe('VideoRecovery', () => {
  let missing: number[];
  let canDownload: boolean;
  let deps: any;
  let recovery: VideoRecovery;

  beforeEach(() => {
    vi.useFakeTimers();
    missing = [];
    canDownload = true;
    deps = {
      missingChunks: vi.fn(async () => missing),
      downloadMissing: vi.fn(async () => {}),
      canDownload: vi.fn(async () => canDownload),
      downloadAgain: vi.fn(async () => {}),
      reload: vi.fn(),
    };
    recovery = new VideoRecovery(deps);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const player = () => document.createElement('video');

  /** A video fails, and all that follows from it happens */
  const fail = async (video: HTMLVideoElement, currentTime = 60, errorCode = DECODE, storedAs = FILM) => {
    await recovery.failed({ storedAs, video, errorCode, currentTime, layoutId: 5 });
    await vi.advanceTimersByTimeAsync(3000);
  };

  it('downloads the missing chunks and keeps the others', async () => {
    missing = [3, 4];
    await fail(player());
    expect(deps.downloadMissing).toHaveBeenCalledExactlyOnceWith(FILM);
    expect(deps.downloadAgain).not.toHaveBeenCalled();
    expect(deps.reload).not.toHaveBeenCalled();
  });

  it('keeps a complete file at its first error and goes on from there', async () => {
    const video = player();
    await fail(video);
    expect(deps.downloadAgain).not.toHaveBeenCalled();
    expect(deps.reload).toHaveBeenCalledExactlyOnceWith(video, 60);
  });

  it('waits a moment before it loads the file again', async () => {
    await recovery.failed({ storedAs: FILM, video: player(), errorCode: DECODE, currentTime: 60 });
    expect(deps.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it('downloads a file again that fails twice at about the same place', async () => {
    const video = player();
    await fail(video, 60);
    await fail(video, 61.5);
    expect(deps.downloadAgain).toHaveBeenCalledExactlyOnceWith(FILM, 5);
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it('never deletes a complete file because of the network', async () => {
    const video = player();
    for (let i = 0; i < 5; i++) await fail(video, 60, NETWORK);
    expect(deps.downloadAgain).not.toHaveBeenCalled();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it('never deletes a file when it is not known whether it is complete', async () => {
    deps.missingChunks.mockRejectedValue(new Error('refused'));
    const video = player();
    for (let i = 0; i < 5; i++) await fail(video, 0, 4);
    expect(deps.downloadAgain).not.toHaveBeenCalled();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it('keeps the file while it cannot be downloaded, and tries again at a later error', async () => {
    canDownload = false;
    const video = player();
    for (let i = 0; i < 4; i++) await fail(video);
    expect(deps.downloadAgain).not.toHaveBeenCalled();
    expect(deps.reload).toHaveBeenCalledOnce();

    canDownload = true;
    await fail(video);
    expect(deps.downloadAgain).toHaveBeenCalledOnce();
  });

  it('keeps the file when asking the CMS fails', async () => {
    deps.canDownload.mockRejectedValue(new Error('no answer'));
    const video = player();
    await fail(video);
    await fail(video);
    expect(deps.downloadAgain).not.toHaveBeenCalled();
  });

  it('takes two players of one file that fail together as one error', async () => {
    const [one, two] = [player(), player()];
    await Promise.all([fail(one), fail(two)]);
    expect(deps.downloadAgain).not.toHaveBeenCalled();
    expect(deps.reload.mock.calls).toEqual([[one, 60], [two, 60]]);
  });

  it('keeps all the files when several videos fail together', async () => {
    await Promise.all([fail(player(), 5, DECODE, '1.mp4'), fail(player(), 9, DECODE, '2.mp4'), fail(player(), 9, DECODE, '3.mp4')]);
    expect(deps.downloadAgain).not.toHaveBeenCalled();
    expect(deps.reload).toHaveBeenCalledTimes(3);
  });

  it('forgets an error once the file has played well past it', async () => {
    const video = player();
    for (let i = 0; i < 4; i++) {
      await fail(video);
      for (let time = 60; time < 70; time += 0.25) recovery.played(FILM, video, time);
    }
    expect(deps.downloadAgain).not.toHaveBeenCalled();
    expect(deps.reload).toHaveBeenCalledTimes(4);
  });

  it('downloads a file only once when the new copy fails the same way', async () => {
    const video = player();
    for (let i = 0; i < 10; i++) {
      await fail(video);
      if (deps.downloadAgain.mock.calls.length) recovery.downloaded(FILM);
    }
    expect(deps.downloadAgain).toHaveBeenCalledOnce();
  });

  it('leaves the file alone while its new copy is on the way', async () => {
    const video = player();
    for (let i = 0; i < 6; i++) await fail(video);
    expect(deps.downloadAgain).toHaveBeenCalledOnce();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it('starts from zero when the file could not be deleted', async () => {
    deps.downloadAgain.mockRejectedValueOnce(new Error('refused'));
    const video = player();
    for (let i = 0; i < 4; i++) await fail(video);
    expect(deps.downloadAgain).toHaveBeenCalledTimes(2);
  });
});
