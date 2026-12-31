// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <pau@xiboplayer.org>
/**
 * What the lead of a sync group offers to the other screens: a way from the
 * network to its relay, and an announcement. The CMS can make another screen
 * the lead at any time, so both follow the settings while the server runs.
 */

import http from 'node:http';
import { createLogger } from '@xiboplayer/utils';
import { advertiseSyncService, getLanIps } from './discovery.js';
import { isLoopbackAddress } from './local-access.js';

const log = createLogger('SyncLead', 'INFO');

/** The announcement of this player as a lead. There is never more than one. */
export function createAnnouncement() {
  let current = null; // { what, key, advert }

  function stop() {
    if (!current) return;
    const { what, advert } = current;
    current = null;
    advert.stop();
    log.info(`mDNS: sync group ${what.syncGroupId} no longer advertised`);
  }

  return {
    stop,
    /** Changes nothing when the same is announced already */
    start({ port, syncGroupId, displayId, cmsUrl }) {
      const what = {
        port: Number(port),
        syncGroupId: String(syncGroupId),
        displayId: displayId || current?.what.displayId || 'unknown',
        cmsUrl,
      };
      // An announcement keeps the addresses that the machine had when it was made
      const key = JSON.stringify([what, getLanIps()]);
      if (current?.key === key) return;
      stop();
      current = { what, key, advert: advertiseSyncService(what) };
      log.info(`mDNS: advertising sync group ${what.syncGroupId} on port ${what.port}`);
    },
  };
}

/**
 * Lets the other screens reach the relay of the player's server, and nothing
 * else of it. The server itself usually listens on this machine only.
 */
function createRelayDoor(server) {
  let open = null; // { key, port, doors, sockets }

  function close() {
    if (!open) return;
    const { port, doors, sockets } = open;
    open = null;
    for (const door of doors) door.close();
    for (const socket of sockets) socket.destroy();
    log.info(`Relay on port ${port} closed to the network`);
  }

  async function listen(host, port, sockets) {
    const door = http.createServer((_req, res) => res.writeHead(404).end());
    door.on('upgrade', (...args) => server.emit('upgrade', ...args));
    door.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      door.once('error', reject);
      door.listen(port, host, resolve);
    });
    door.on('error', (err) => log.error('Relay error:', err.message));
    return door;
  }

  /** Make the door match the settings; null as port closes it */
  async function apply(port, secret) {
    const own = server.address();
    if (port === own?.port && !isLoopbackAddress(own.address)) port = null; // on the network already
    // Next to a server on localhost, the same port is only free on the other addresses
    const hosts = port === own?.port ? getLanIps() : ['0.0.0.0'];
    const key = JSON.stringify([port, secret, hosts]);
    if (open?.key === key) return;
    close();
    if (port === null) return;
    if (!secret) {
      log.warn('Relay not opened to the network: without a CMS key it would accept anybody');
      return;
    }
    if (hosts.length === 0) log.warn('Relay not opened to the network: this machine has no address there');
    const doors = [];
    const sockets = new Set();
    for (const host of hosts) {
      try {
        doors.push(await listen(host, port, sockets));
      } catch (err) {
        // The player itself works without it; the next sync settings try again
        log.error(`Relay not opened on ${host}:${port}: ${err.message}`);
      }
    }
    if (doors.length === 0) return;
    open = { key, port, doors, sockets };
    log.info(`Relay open to the network on port ${port}`);
  }

  return { apply, close };
}

/**
 * @param {import('http').Server} server — the player's server, with the relay attached
 * @param {ReturnType<typeof createAnnouncement>} announcement
 */
export function createSyncLead(server, announcement) {
  const door = createRelayDoor(server);
  server.on('close', () => { door.close(); announcement.stop(); });

  async function apply({ sync, cmsUrl, hardwareKey }, secret) {
    if (!server.listening) return;
    const wanted = Number(sync?.syncPublisherPort);
    const port = Number.isInteger(wanted) && wanted > 0 && wanted < 65536 ? wanted : server.address().port;
    await door.apply(sync?.isLead ? port : null, secret);
    if (sync?.isLead && sync.syncGroupId) {
      announcement.start({ port, syncGroupId: sync.syncGroupId, displayId: hardwareKey, cmsUrl });
    } else {
      announcement.stop();
    }
  }

  // One change at a time
  let last = Promise.resolve();
  return {
    /** Take the role that these settings of the player give to it */
    follow(config, secret) {
      last = last.then(() => apply(config, secret)).catch((err) => log.error('Sync settings not applied:', err.message));
      return last;
    },
  };
}
