// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
/**
 * Fetching media streams for the player page (/stream-proxy).
 *
 * The address comes from widget content, so it may name any host. Streams on
 * the customer's own network are normal; services on this machine are not a
 * stream source. The address is checked where the connection is made, which
 * covers host names and every redirect.
 */

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';
import { text } from 'node:stream/consumers';

const MAX_REDIRECTS = 5;
const IDLE_MS = 30000;

const forbidden = new net.BlockList();
forbidden.addSubnet('0.0.0.0', 8);
forbidden.addSubnet('127.0.0.0', 8);
forbidden.addSubnet('169.254.0.0', 16);
forbidden.addAddress('::', 'ipv6');
forbidden.addAddress('::1', 'ipv6');
forbidden.addSubnet('fe80::', 10, 'ipv6');

const familyOf = (ip) => ({ 4: 'ipv4', 6: 'ipv6' }[net.isIP(ip)]);

/** This machine (any of its addresses now), a link-local address, or not an address at all. */
export function isForbiddenAddress(address) {
  const ip = address.split('%')[0]; // fe80::1%eth0
  const family = familyOf(ip);
  if (!family || forbidden.check(ip, family)) return true;

  const own = new net.BlockList();
  for (const { address: ownIp } of Object.values(os.networkInterfaces()).flat()) own.addAddress(ownIp, familyOf(ownIp));
  return own.check(ip, family);
}

function forbiddenError(host) {
  return Object.assign(new Error(`Not a stream source: ${host}`), { code: 'FORBIDDEN_ADDRESS' });
}

/** dns.lookup for http.request: the address that is checked is the one used. */
function checkedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err);
    if (found.some(({ address }) => isForbiddenAddress(address))) return callback(forbiddenError(hostname));
    if (options.all) callback(null, found);
    else callback(null, found[0].address, found[0].family);
  });
}

// Own agents, so that no connection opened without the check is reused
const clients = {
  'http:': { request: http.request, agent: new http.Agent({ keepAlive: true }) },
  'https:': { request: https.request, agent: new https.Agent({ keepAlive: true }) },
};

/**
 * GET a stream address, following redirects.
 * @param {string} address
 * @param {Record<string, string>} headers
 * @param {ReturnType<typeof import('./upstream-proxy.js').createOutgoing>} outgoing
 * @returns {Promise<{ response: http.IncomingMessage, url: URL }>}
 */
export function openStream(address, headers, outgoing, redirects = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    const client = clients[url.protocol];
    // http.request looks up names only: check literal addresses here
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!client || (net.isIP(host) && isForbiddenAddress(host))) throw forbiddenError(url.host);

    const follow = (response) => {
      const { location } = response.headers;
      if (![301, 302, 303, 307, 308].includes(response.statusCode) || !location) return resolve({ response, url });
      response.resume();
      if (redirects === 0) return reject(new Error('Too many redirects'));
      try {
        resolve(openStream(new URL(location, url).href, headers, outgoing, redirects - 1));
      } catch (err) {
        reject(err);
      }
    };

    // The upstream proxy looks the name up, and cannot reach this machine as itself
    if (outgoing.usesProxy(url)) {
      outgoing.request(url, { headers: { ...headers, 'Accept-Encoding': 'identity' } })
        .then(({ statusCode, headers: received, body }) => follow(Object.assign(body, { statusCode, headers: received })))
        .catch(reject);
      return;
    }

    const req = client.request(url, { agent: client.agent, lookup: checkedLookup, headers: { ...headers, 'Accept-Encoding': 'identity' } });
    req.setTimeout(IDLE_MS, () => req.destroy(new Error('No data from the stream server')));
    req.on('error', reject);
    req.on('response', follow);
    req.end();
  });
}

const MEDIA_TYPE = /^(video\/|audio\/|text\/vtt$|application\/(vnd\.apple\.mpegurl|x-mpegurl|mpegurl|mp4|octet-stream)$|binary\/octet-stream$)/;
const TYPE_BY_EXTENSION = {
  m3u8: 'application/vnd.apple.mpegurl', m3u: 'application/vnd.apple.mpegurl',
  ts: 'video/mp2t', m2ts: 'video/mp2t', mp4: 'video/mp4', m4s: 'video/mp4', m4v: 'video/mp4', cmfv: 'video/mp4',
  m4a: 'audio/mp4', cmfa: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', vtt: 'text/vtt', webvtt: 'text/vtt',
  key: 'application/octet-stream',
};

/**
 * The type to serve a stream answer with, or null if it is not media. Anything
 * a browser would run or show as a page must not appear on the player's address.
 * @param {string|undefined} contentType
 * @param {URL} url
 */
export function streamType(contentType, url) {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  if (MEDIA_TYPE.test(type)) return contentType;
  // Servers often label playlists and segments wrongly: go by the name
  const byName = TYPE_BY_EXTENSION[url.pathname.split('.').pop().toLowerCase()];
  if (byName) return byName;
  return type === '' || type === 'text/plain' ? 'application/octet-stream' : null;
}

/** Read a whole answer as text; some servers compress playlists unasked. */
export function readText(response) {
  const unpack = { gzip: zlib.createGunzip, br: zlib.createBrotliDecompress, deflate: zlib.createInflate }[response.headers['content-encoding']];
  return text(unpack ? pipeline(response, unpack(), () => {}) : response);
}

/**
 * Point every address in an HLS playlist to the proxy: the segments and
 * variants, and the URI attribute of keys, init segments and other tracks.
 * @param {string} playlist
 * @param {URL} base
 * @param {(address: string) => string} proxied
 */
export function rewritePlaylist(playlist, base, proxied) {
  const rewrite = (uri) => {
    const url = uri && URL.canParse(uri, base) ? new URL(uri, base) : null;
    return url && url.protocol in clients ? proxied(url.href) : uri; // data: and DRM keys stay
  };
  return playlist.replace(/^.+$/gm, (line) => {
    if (!line.startsWith('#')) return line.trim() ? rewrite(line.trim()) : line;
    // Only tags with attributes (#EXT-X-…:), and only a URI that is one
    if (!/^#EXT-X-[A-Z-]+:/.test(line)) return line;
    return line.replace(/([:,])URI="([^"]*)"/g, (_all, before, uri) => `${before}URI="${rewrite(uri)}"`);
  });
}
