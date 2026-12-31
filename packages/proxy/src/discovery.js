// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * mDNS sync discovery — advertise/discover sync leads on the LAN.
 * Uses bonjour-service (pure JS, zero native deps).
 */

import { createHash, randomBytes } from 'node:crypto';
import os from 'os';
import { Bonjour } from 'bonjour-service';
import { createLogger } from '@xiboplayer/utils';

const log = createLogger('SyncDiscovery', 'INFO');

const SERVICE_TYPE = 'xibo-sync';

// Interface name prefixes to skip (Docker, VPN, bridges)
const SKIP_IFACE_PREFIXES = ['docker', 'br-', 'veth', 'virbr', 'tun', 'tap'];

/**
 * The IPv4 addresses of this machine on the network, without Docker and VPNs.
 * @returns {string[]}
 */
export function getLanIps() {
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !SKIP_IFACE_PREFIXES.some((p) => name.startsWith(p)))
    .flatMap(([, addrs]) => addrs.filter((addr) => addr.family === 'IPv4' && !addr.internal))
    .map((addr) => addr.address);
}

/**
 * Get the first non-internal, non-Docker IPv4 address.
 * @returns {string} LAN IP or empty string
 */
export function getLanIp() {
  return getLanIps()[0] || '';
}

/**
 * Tells one CMS from another without naming it: everybody on the network can
 * read an announcement. Made from the address, never from the CMS key: a short
 * key could be guessed from its hash.
 *
 * @param {string} cmsUrl
 * @returns {string} empty when there is no address
 */
function cmsMark(cmsUrl) {
  if (!cmsUrl) return '';
  let address = String(cmsUrl).trim();
  try {
    // http or https, capitals, a slash at the end: still the same CMS
    const { host, pathname } = new URL(address);
    address = host + pathname.replace(/\/+$/, '');
  } catch { /* not an address: as it was written */ }
  return createHash('sha256').update(address).digest('hex').slice(0, 16);
}

/**
 * Advertise this player as a sync lead via mDNS.
 *
 * @param {Object} opts
 * @param {number} opts.port - WebSocket relay port (e.g. 9590)
 * @param {string} opts.syncGroupId - CMS sync group identifier
 * @param {string} opts.displayId - Lead's hardware key
 * @param {string} opts.cmsUrl - Address of the CMS that made the group; followers join no lead without it
 * @returns {{ stop: () => void }}
 */
export function advertiseSyncService({ port, syncGroupId, displayId, cmsUrl }) {
  const bonjour = new Bonjour();
  const cms = cmsMark(cmsUrl);
  const service = bonjour.publish({
    // A name that is in use on the network is not announced, and two CMSs can have the same group number
    name: `xibo-sync-${syncGroupId}-${randomBytes(4).toString('hex')}`,
    type: SERVICE_TYPE,
    port,
    txt: { syncGroupId: String(syncGroupId), displayId: String(displayId), ...(cms && { cms }) },
  });

  return {
    stop() {
      service.stop(() => {});
      bonjour.destroy();
    },
  };
}

/**
 * Discover the sync lead of a group on the LAN. Group numbers are only unique
 * within one CMS, so a lead of another CMS is not joined: its wall is another
 * one. A lead of an older version does not say of which CMS it is; it is
 * joined only when no lead of this CMS answers in time, so that a wall keeps
 * together while its screens are updated one after the other.
 *
 * @param {Object} opts
 * @param {string} opts.syncGroupId - CMS sync group to find
 * @param {string} opts.cmsUrl - Address of the CMS that made the group
 * @param {number} [opts.timeout=10000] - Max ms to wait
 * @returns {Promise<{ host: string, port: number } | null>}
 */
export function discoverSyncLead({ syncGroupId, cmsUrl, timeout = 10000 }) {
  const cms = cmsMark(cmsUrl);
  return new Promise((resolve) => {
    const bonjour = new Bonjour();
    const others = new Set();
    let older = null;
    let resolved = false;

    const browser = bonjour.find({ type: SERVICE_TYPE }, (service) => {
      if (resolved) return;
      const txt = service.txt || {};
      if (String(txt.syncGroupId) !== String(syncGroupId)) return;
      // service.addresses contains IPs; prefer IPv4
      const host = (service.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a))
        || service.host;
      if (!txt.cms) {
        older ??= { host, port: service.port };
        return;
      }
      if (txt.cms !== cms) {
        others.add(host);
        return;
      }
      resolved = true;
      browser.stop();
      bonjour.destroy();
      resolve({ host, port: service.port });
    });

    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        browser.stop();
        bonjour.destroy();
        if (others.size > 0) log.warn(`Sync group ${syncGroupId}: not joined, lead of another CMS: ${[...others].join(', ')}`);
        if (older) log.warn(`Sync group ${syncGroupId}: joining ${older.host}, which has an older version and does not name its CMS`);
        resolve(older);
      }
    }, timeout);
  });
}
