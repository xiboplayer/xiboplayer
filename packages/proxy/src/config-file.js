// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * config.json on disk — safe against power cuts.
 *
 * The shells treat a config.json without a cmsUrl as "not configured" and clear
 * the browser profile, which holds the identity of the display. A damaged file
 * must therefore never look like an empty one. Writes are atomic, the last good
 * content is kept next to the file as config.json.bak, and a damaged file is
 * restored from it.
 */

import fs from 'fs';
import path from 'path';
import { createLogger } from '@xiboplayer/utils';

const log = createLogger('ConfigFile', 'INFO');

const backupPath = (filePath) => `${filePath}.bak`;

/** Parse a config file. Throws unless it holds a JSON object. */
function parse(text) {
  const config = JSON.parse(text);
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('not a JSON object');
  return config;
}

/** Replace a file in one step: the old content stays until the new one is on disk. */
function writeAtomic(filePath, text) {
  // Follow a link, or the rename would replace the link itself
  let target = filePath;
  try { target = fs.realpathSync(filePath); } catch (_) {}

  const tmpPath = `${target}.tmp`;
  try {
    fs.rmSync(tmpPath, { force: true }); // a leftover would keep its old mode
    const fd = fs.openSync(tmpPath, 'w', 0o600); // it holds the CMS key
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, target);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }

  // Make the rename itself durable (not possible on every platform)
  try {
    const dirFd = fs.openSync(path.dirname(target), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (_) {}
}

/**
 * Write config.json and its backup.
 *
 * @param {string} filePath
 * @param {object} config
 */
export function writeConfigFile(filePath, config) {
  const text = JSON.stringify(config, null, 2);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // One after the other, so that one of the two is always complete
  if (!holds(filePath, text)) writeAtomic(filePath, text);
  try {
    if (!holds(backupPath(filePath), text)) writeAtomic(backupPath(filePath), text);
  } catch (error) {
    // The configuration is saved. An error here would tell the caller that it is not.
    log.warn(`No copy of ${path.basename(filePath)}: ${error.message}`);
  }
}

/** The page saves its sync settings at every collection, mostly unchanged: spare the disk. */
function holds(filePath, text) {
  try {
    return fs.readFileSync(filePath, 'utf8') === text;
  } catch (_) {
    return false;
  }
}

/**
 * Read config.json, restoring it from the last good copy when it is damaged.
 *
 * `source` says where the result comes from:
 * - `file`    — config.json is good
 * - `backup`  — it was damaged and has been restored
 * - `missing` — there is no config.json (first start, or deleted on purpose)
 * - `damaged` — it is damaged and there is no good copy. This is NOT an
 *               unconfigured player: do not clear any stored data.
 *
 * @param {string} filePath
 * @returns {{ config: object|null, source: 'file'|'backup'|'missing'|'damaged' }}
 */
export function loadConfigFile(filePath) {
  let config;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    config = parse(text);
    keepCopy(filePath, text);
    return { config, source: 'file' };
  } catch (err) {
    if (err.code === 'ENOENT') return { config: null, source: 'missing' };
    log.error(`${filePath} is damaged: ${err.message}`);
  }

  let text;
  try {
    text = fs.readFileSync(backupPath(filePath), 'utf8');
    config = parse(text);
  } catch (_) {
    log.error('There is no good copy of it');
    return { config: null, source: 'damaged' };
  }

  try {
    writeAtomic(filePath, text);
    log.warn(`Restored ${filePath} from its last good copy`);
  } catch (err) {
    log.error(`Using the last good copy; could not restore the file: ${err.message}`);
  }
  return { config, source: 'backup' };
}

/** Update the backup after a good read. A failure here must not stop the player. */
function keepCopy(filePath, text) {
  const copy = backupPath(filePath);
  try {
    if (!holds(copy, text)) writeAtomic(copy, text);
  } catch (err) {
    log.warn(`Could not keep a copy of ${filePath}: ${err.message}`);
  }
}
