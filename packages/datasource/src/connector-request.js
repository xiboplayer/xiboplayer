// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * HTTP requests of data connector scripts (xiboDC.makeRequest).
 *
 * The local server makes them if it can, because it can read answers that a
 * browser would keep from the page. It only does so for servers named in the
 * script. For others, or without a local server, the page asks directly and
 * the other side has to allow it (CORS).
 */

const RELAY = '/data-connector/request';
const TIMEOUT_MS = 30000;
const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;

/** The address, unless it is one of the player itself */
function checkAddress(address, page) {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (!url || !/^https?:$/.test(url.protocol)) throw new Error(`Not a valid address: ${address}`);
  const own = new URL(page);
  if (LOOPBACK.test(own.hostname) && LOOPBACK.test(url.hostname) && url.port === own.port) {
    throw new Error('The address is of the player itself');
  }
  return url;
}

/** Headers as [{ key, value }], as the CMS documents them, or as an object */
function readHeaders(headers) {
  return Array.isArray(headers) ? Object.fromEntries(headers.map(({ key, value }) => [key, value])) : { ...headers };
}

/**
 * @param {{ url: string, type?: string, headers?: Array|Object, data?: any }} request
 * @param {Object} options
 * @param {string} options.script - File name of the script that asks
 * @param {typeof fetch} [options.fetch]
 * @param {string} [options.page] - Address of the player page
 * @returns {Promise<{ status: number, body: string }>}
 */
export async function connectorRequest(
  { url: address, type, headers: given, data },
  { script, fetch = globalThis.fetch.bind(globalThis), page = globalThis.location.href },
) {
  const url = checkAddress(address, page);
  const method = (type || 'GET').toUpperCase();
  const headers = readHeaders(given);
  let body;
  if (data !== undefined && data !== null) {
    if (method === 'GET' || method === 'HEAD') {
      for (const [name, value] of new URLSearchParams(data)) url.searchParams.append(name, value);
    } else {
      body = typeof data === 'string' ? data : JSON.stringify(data);
      const hasType = Object.keys(headers).some(name => name.toLowerCase() === 'content-type');
      if (!hasType) headers['Content-Type'] = 'application/json';
    }
  }

  const relayed = await fetch(RELAY, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ script, url: url.href, method, headers, body }),
  }).catch(() => null); // no local server
  if (relayed?.ok) return relayed.json();
  if (relayed && relayed.status >= 500 && relayed.status !== 501) {
    throw new Error((await relayed.json().catch(() => null))?.error || 'The server did not answer');
  }

  const response = await fetch(url.href, {
    method, headers, body, credentials: 'omit', signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: response.status, body: await response.text() };
}
