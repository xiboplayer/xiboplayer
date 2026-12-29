// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Access rule for the routes that read or change the player itself.
 *
 * The server can listen on the network (a sync lead must be reachable by its
 * followers), and pages shown in a layout run next to the player page. Only
 * the player page and the launcher, both on this machine, may use these routes.
 */

function isLoopbackAddress(address) {
  const ip = (address || '').replace(/^::ffff:/i, '');
  return ip === '::1' || ip.startsWith('127.');
}

/** True when the request comes from this machine, for this server, from its own page. */
export function isLocalPlayerRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;

  const host = (req.headers.host || '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '');
  if (hostname !== 'localhost' && hostname !== '[::1]' && !/^127(\.\d{1,3}){3}$/.test(hostname)) return false;

  // Browsers omit Origin on plain same-origin GETs; command-line tools never send it.
  const { origin } = req.headers;
  return !origin || origin.toLowerCase() === `http://${host}`;
}

/** Express middleware: 403 unless the request passes isLocalPlayerRequest(). */
export function requireLocalPlayer(req, res, next) {
  if (isLocalPlayerRequest(req)) return next();
  res.status(403).json({ error: 'Only available to the player on this machine' });
}
