// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Commands of a layout that change its state (SMIL State):
 *
 *   xp:setState:<name>:<value>   xp:setState:language:'en'
 *   xp:newState:<name>:<value>   the same: a missing name is created
 *   xp:delState:<name>
 *
 * A nested name is written kiosk/language or kiosk.language; xpIf reads it as
 * kiosk.language. A value between quotes is text; without them, true, false
 * and numbers are read as such, and anything else is text.
 */

const COMMAND = /^xp:(?:(?:setState|newState):([^:]+):(.*)|delState:([^:]+))$/s;

/** Is this a command for the player itself, not one defined in the CMS? */
export function isPlayerCommand(code) {
  return typeof code === 'string' && code.startsWith('xp:');
}

/** What a state command asks for, or null when it cannot be read */
export function parseStateCommand(code) {
  const [, name, value, deleted] = COMMAND.exec(code) ?? [];
  if (deleted) return { name: toPath(deleted), isDelete: true };
  return name ? { name: toPath(name), value: toValue(value.trim()) } : null;
}

const toPath = (name) => name.trim().replaceAll('/', '.');

function toValue(text) {
  const quoted = /^(['"])(.*)\1$/s.exec(text);
  if (quoted) return quoted[2];
  if (text === 'true' || text === 'false') return text === 'true';
  // Not 007 or 1e3, which would be written back in another form
  const number = Number(text);
  return Number.isFinite(number) && String(number) === text ? number : text;
}
