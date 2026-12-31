// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Access rule for the local HTTP server.
 *
 * The server can listen on the network (a sync lead must be reachable by its
 * followers), and pages shown in a layout run next to the player page. Only
 * the player page and the launcher, both on this machine, may use it over HTTP.
 * Followers need the /sync WebSocket only, which has its own check.
 */

import { PLAYER_API } from '@xiboplayer/utils';

export function isLoopbackAddress(address) {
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

/** Set on every request this server makes, so that it never serves itself. */
export const FORWARDED_HEADER = 'x-xiboplayer-forwarded';

/**
 * Started by another site: an image, a frame, a link. Browsers send no Origin
 * with those. Opening the player page itself is fine: packaged apps show it in
 * a frame, and the other site cannot look inside.
 */
function isStartedElsewhere(req) {
  if (!['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) return false;
  const isPage = /^\/(player(\/|$)|$)/.test(req.path) && !req.path.startsWith(`${PLAYER_API}/`);
  return !(isPage && req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate');
}

/** Express middleware: 403 for everyone but the player page and tools on this machine. */
export function requireLocalPlayer(req, res, next) {
  if (isLocalPlayerRequest(req) && !isStartedElsewhere(req) && !(FORWARDED_HEADER in req.headers)) return next();
  res.status(403).json({ error: 'Only available to the player on this machine' });
}
