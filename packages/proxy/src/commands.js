// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas

/** Xibo command types for other kinds of player */
const OTHER_TYPES = /^(rs232|http|intent|tpv_led)\|/i;

/**
 * Read a command as the CMS sends it: "shell|command line" or just "command line".
 * Any other "|" belongs to the command line.
 *
 * @param {string} commandString
 * @returns {{ cmd: string } | { reason: string }}
 */
export function parseCommand(commandString) {
  if (!commandString) return { reason: 'Empty command' };
  const other = commandString.match(OTHER_TYPES);
  if (other) return { reason: `Command type ${other[1]} is not supported` };
  const cmd = commandString.replace(/^shell\|/i, '').trim();
  return cmd ? { cmd } : { reason: 'Empty command after prefix strip' };
}

/** What to call a command in the log: the program only, its arguments can hold passwords. */
export function commandLabel(cmd) {
  const program = cmd.split(/\s+/)[0];
  return program.includes('=') ? '(command)' : program;
}

/** Undo one level of XML escaping. */
export function unescapeXml(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (_all, dec, hex, name) =>
    (name ? named[name.toLowerCase()] : String.fromCodePoint(parseInt(dec || hex, dec ? 10 : 16))));
}

/** XML parsers read every line end as "\n": compare commands the same way. */
export const normalizeCommand = (command) => command.replace(/\r\n?/g, '\n').trim();

/** Every "commandString" in a JSON value */
function findCommandStrings(value) {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) =>
    (key === 'commandString' && typeof item === 'string' ? [item] : findCommandStrings(item)));
}

/**
 * The HTTP commands in the CMS's answer to a display registration, over SOAP
 * (the XML of the display inside the XML of the envelope) or REST (JSON).
 * @param {string} text
 * @returns {Set<string>|null} null if this is not such an answer
 */
export function readHttpCommands(text) {
  let found;
  if (/^\s*\{/.test(text)) {
    try { found = findCommandStrings(JSON.parse(text)); } catch { return null; }
  } else {
    if (!/RegisterDisplayResponse/.test(text)) return null;
    const pattern = /<commandString>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/commandString>|\bcommandString="([^"]*)"/g;
    found = [...unescapeXml(text).matchAll(pattern)].map(([, cdata, element, attribute]) => cdata ?? unescapeXml(element ?? attribute));
  }
  return new Set(found.map(normalizeCommand).filter((command) => command.startsWith('http|')));
}

/**
 * The HTTP commands written in the shell command widgets of a layout, one per
 * platform and URL encoded by PHP, which writes a space as "+".
 * @param {string} xlf
 * @returns {Set<string>}
 */
export function readLayoutHttpCommands(xlf) {
  const options = xlf.matchAll(/<((?:global|android|linux|tizen|webos|windows|chromeos)Command)>([^<]*)<\/\1>/g);
  const found = [...options].map(([, , text]) => {
    try { return decodeURIComponent(unescapeXml(text).replace(/\+/g, ' ')); } catch { return ''; }
  });
  return new Set(found.map(normalizeCommand).filter((command) => command.startsWith('http|')));
}

/**
 * Read an HTTP command: http|<url>|<content type>|{"method":…,"headers":"<JSON>","body":…}
 * Throws if it cannot be read.
 * @returns {{ url: URL, method: string, headers: Headers, body: string|undefined }}
 */
export function parseHttpCommand(command) {
  const [, address, contentType, ...rest] = command.split('|');
  const url = new URL(address);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Not an HTTP address');
  const { method = 'POST', headers = {}, body } = JSON.parse(rest.join('|') || '{}');
  const extra = typeof headers === 'string' ? JSON.parse(headers || '{}') : headers;
  const request = { url, method: method.toUpperCase(), headers: new Headers({ 'Content-Type': contentType || 'application/json' }) };
  for (const [name, value] of Object.entries(extra)) request.headers.set(name, String(value));
  if (body && !['GET', 'HEAD'].includes(request.method)) request.body = typeof body === 'string' ? body : JSON.stringify(body);
  return request;
}

/** Read at most `limit` bytes of an answer and drop the rest. */
export async function readStart(response, limit) {
  const pieces = [];
  let size = 0;
  if (response.body) {
    for await (const piece of response.body) {
      pieces.push(piece);
      size += piece.length;
      if (size > limit) break; // ends the transfer
    }
  }
  return { body: Buffer.concat(pieces).subarray(0, limit).toString('utf8'), truncated: size > limit };
}
