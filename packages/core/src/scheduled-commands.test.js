// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Scheduled commands across player restarts.
 *
 * The CMS keeps a past command in the schedule for up to an hour, so a
 * scheduled reboot must be remembered on disk or it repeats after each start.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PlayerCore } from './player-core.js';

const MINUTE = 60000;
let testId = 0;

describe('Scheduled commands across restarts', () => {
  let cmsId;
  let cores;
  let commands;

  /** Start a player on the same storage, as after a reboot */
  function startPlayer() {
    const core = new PlayerCore({
      config: { cmsUrl: 'https://test.cms.com', hardwareKey: 'hw', serverKey: 'key' },
      xmds: {},
      schedule: { getCommands: () => commands },
      renderer: {},
      cmsId,
    });
    const ran = [];
    core.on('scheduled-command', (command) => ran.push(command.code));
    cores.push(core);
    return { core, ran };
  }

  beforeEach(() => {
    cmsId = `scheduled-commands-${++testId}`;
    cores = [];
    commands = [];
  });

  afterEach(() => {
    cores.forEach(core => core.cleanup());
    vi.useRealTimers();
  });

  it('runs a scheduled reboot once, not again after the restart', async () => {
    commands = [{ code: 'REBOOT', date: new Date(Date.now() - MINUTE).toISOString() }];

    const first = startPlayer();
    await first.core._processScheduledCommands();
    expect(first.ran).toEqual(['REBOOT']);

    const second = startPlayer();
    await second.core._processScheduledCommands();
    expect(second.ran).toEqual([]);
  });

  it('has saved the command by the time it runs', async () => {
    const date = new Date(Date.now() - MINUTE).toISOString();
    commands = [{ code: 'REBOOT', date }];
    const { core } = startPlayer();

    // Power is cut by the command itself: only what is on disk now survives
    let restarted;
    core.on('scheduled-command', () => { restarted = startPlayer(); });
    await core._processScheduledCommands();

    await restarted.core._processScheduledCommands();
    expect(restarted.ran).toEqual([]);
  });

  it('does not run a command it could not save', async () => {
    commands = [{ code: 'REBOOT', date: new Date(Date.now() - MINUTE).toISOString() }];
    const { core, ran } = startPlayer();
    await core._offlineDbReady;
    const db = core._offlineDb;
    core._offlineDb = {
      transaction: (store, mode) => {
        if (mode === 'readwrite') throw new Error('disk full');
        return db.transaction(store, mode);
      },
    };

    await core._processScheduledCommands();
    expect(ran).toEqual([]);

    // Storage works again: the command is still due
    await core._processScheduledCommands();
    expect(ran).toEqual(['REBOOT']);
  });

  it('does not run commands when the saved list cannot be read', async () => {
    commands = [{ code: 'REBOOT', date: new Date(Date.now() - MINUTE).toISOString() }];
    const { core, ran } = startPlayer();
    await core._offlineDbReady;
    core._offlineDb = { transaction: () => { throw new Error('cannot read'); } };

    await core._processScheduledCommands();
    expect(ran).toEqual([]);
  });

  it('skips a command that is more than a few minutes late', async () => {
    commands = [
      { code: 'REBOOT', date: new Date(Date.now() - 6 * MINUTE).toISOString() },
      { code: 'RESTART', date: new Date(Date.now() - 4 * MINUTE).toISOString() },
    ];
    const { core, ran } = startPlayer();
    await core._processScheduledCommands();
    expect(ran).toEqual(['RESTART']);
  });

  it('does not repeat a command when the schedule changes', async () => {
    commands = [{ code: 'REBOOT', date: new Date(Date.now() - MINUTE).toISOString() }];
    const { core, ran } = startPlayer();
    core.schedule.setSchedule = vi.fn();
    core.schedule.getDataConnectors = () => [];

    await core._processScheduledCommands();
    core._applyNewSchedule({});
    await core._processScheduledCommands();
    expect(ran).toEqual(['REBOOT']);
  });

  it('runs a command at its time, without waiting for the next collection', async () => {
    const { core, ran } = startPlayer();
    await core._offlineDbReady;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    commands = [{ code: 'REBOOT', date: new Date(Date.now() + 10 * MINUTE).toISOString() }];

    await core._processScheduledCommands();
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(ran).toEqual([]);

    await vi.advanceTimersByTimeAsync(MINUTE + 1000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(ran).toEqual(['REBOOT']));
  });

  it('forgets old commands, so the saved list stays small', async () => {
    const old = `REBOOT|${new Date(Date.now() - 30 * 24 * 60 * MINUTE).toISOString()}`;
    const { core } = startPlayer();
    await core._offlineDbReady;
    core._executedCommands.add(old);

    commands = [{ code: 'RESTART', date: new Date(Date.now() - MINUTE).toISOString() }];
    await core._processScheduledCommands();
    expect([...core._executedCommands]).toEqual([`RESTART|${commands[0].date}`]);
  });
});
