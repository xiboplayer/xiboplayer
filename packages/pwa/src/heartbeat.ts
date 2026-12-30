// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Page heartbeat: tells the local server that this page is alive, so that the
 * launcher can restart a player whose page has crashed or hangs. Must run in
 * the main thread; a worker would go on when the page itself is stuck.
 */

export const HEARTBEAT_INTERVAL_MS = 30_000;

/** Pages from elsewhere (a CMS, an extension, a packaged app) have no launcher to tell. */
export function isLocalServer(address: string): boolean {
  const { protocol, hostname } = new URL(address);
  return protocol === 'http:' && (hostname === 'localhost' || hostname === '[::1]' || hostname.startsWith('127.'));
}

/** Start sending heartbeats. Returns a function that stops them. */
export function startHeartbeat(address: string = window.location.href): () => void {
  if (!isLocalServer(address)) return () => {};

  let known = false;
  const beat = async () => {
    try {
      const { status } = await fetch('/heartbeat', { method: 'POST' });
      if (status === 204) known = true;
      else if (!known) stop(); // another server, or one without heartbeats
    } catch (_) { /* the server may be starting or restarting */ }
  };
  const timer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
  const stop = () => clearInterval(timer);
  beat();
  return stop;
}
