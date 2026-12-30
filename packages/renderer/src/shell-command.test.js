// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
import { describe, expect, it } from 'vitest';
import { commandPlatform, readShellCommand } from './shell-command.js';

describe('commandPlatform', () => {
  it.each([
    ['X11; Linux x86_64', 'linux'],
    ['Windows NT 10.0; Win64; x64', 'windows'],
    ['X11; CrOS x86_64 14541.0.0', 'chromeos'],
    ['Linux; Android 13; TV', 'android'],
    ['Web0S; Linux/SmartTV', 'webos'],
    ['SMART-TV; LINUX; Tizen 6.5', 'tizen'],
    ['', 'linux'],
  ])('%s is %s', (system, platform) => {
    expect(commandPlatform(system)).toBe(platform);
  });
});

describe('readShellCommand', () => {
  const read = (options, platform = 'linux') => readShellCommand({ id: '7', options }, platform);

  it('names a command stored in the CMS by its code only', () => {
    // The CMS sends the options of the other kind too, with old values
    const options = { commandType: 'storedCommand', commandCode: 'reboot', useGlobalCommand: '1', globalCommand: 'rm+old' };
    expect(read(options)).toEqual({ commandCode: 'reboot', commandString: '' });
    expect(read({ commandCode: 'reboot' })).toEqual({ commandCode: 'reboot', commandString: '' });
  });

  const free = {
    commandType: 'createCommand', commandCode: 'old', useGlobalCommand: '0',
    globalCommand: 'shell%7Ceverywhere', linuxCommand: 'shell%7Cecho+%22a%2Bb%22+%3E+%2Ftmp%2Fx', windowsCommand: 'dir',
  };

  it('reads the command written for this platform, as it was typed', () => {
    expect(read(free)).toEqual({ commandCode: 'widget-7', commandString: 'shell|echo "a+b" > /tmp/x' });
    expect(read(free, 'windows').commandString).toBe('dir');
  });

  it('takes the global command if the widget says so, or if there is none for this platform', () => {
    expect(read({ ...free, useGlobalCommand: '1' }).commandString).toBe('shell|everywhere');
    expect(read(free, 'chromeos').commandString).toBe('shell|everywhere');
    expect(read({ ...free, linuxCommand: ' ' }).commandString).toBe('shell|everywhere');
  });

  it.each([
    ['no options', {}],
    ['no code', { commandType: 'storedCommand', commandCode: '', globalCommand: 'x' }],
    ['no command', { commandType: 'createCommand', linuxCommand: '', windowsCommand: 'dir' }],
    ['a command that cannot be decoded', { commandType: 'createCommand', linuxCommand: 'echo %zz' }],
  ])('gives nothing with %s', (_name, options) => {
    expect(read(options)).toBeNull();
  });
});
