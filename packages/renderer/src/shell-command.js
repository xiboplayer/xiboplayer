// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
/**
 * The shell command widget: runs a command when its turn comes, shows nothing.
 *
 * It names a command stored in the CMS, or has its own: one for all players
 * ("global") and one for each platform, URL encoded.
 */

/** @returns {'linux'|'windows'|'chromeos'|'android'|'webos'|'tizen'} the platform as the CMS names it */
export function commandPlatform(userAgent) {
  if (/CrOS/.test(userAgent)) return 'chromeos';
  if (/Tizen/i.test(userAgent)) return 'tizen';
  if (/Web0S|webOS/.test(userAgent)) return 'webos';
  if (/Android/.test(userAgent)) return 'android';
  if (/Windows/.test(userAgent)) return 'windows';
  return 'linux';
}

/** Undo PHP's urlencode(), which writes a space as "+". */
function decode(option) {
  try {
    return decodeURIComponent((option || '').replace(/\+/g, ' ')).trim();
  } catch {
    return '';
  }
}

/**
 * @param {{ id: string, options: Object<string, string> }} widget
 * @param {string} platform - See commandPlatform()
 * @returns {{ commandCode: string, commandString: string }|null} commandString is empty for a
 *   stored command, which the player knows from its registration. null: nothing to run.
 */
export function readShellCommand({ id, options }, platform) {
  if (options.commandType !== 'createCommand') {
    return options.commandCode ? { commandCode: options.commandCode, commandString: '' } : null;
  }
  const own = options.useGlobalCommand === '1' ? '' : decode(options[`${platform}Command`]);
  const commandString = own || decode(options.globalCommand);
  return commandString ? { commandCode: `widget-${id}`, commandString } : null;
}
