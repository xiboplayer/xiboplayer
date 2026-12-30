// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
/**
 * Requests of the local server through the HTTP proxy of the network.
 *
 * config.json:
 *   "httpProxy": {
 *     "url": "http://proxy.example.com:3128",
 *     "username": "…", "password": "…",        // optional
 *     "bypass": ["intranet.example.com", "*.lan.example.com"]  // optional
 *   }
 *
 * This machine and the local network are always reached directly: private
 * addresses, names without a dot and names ending in .local.
 */

import { createRequire } from 'node:module';
import net from 'node:net';

const require = createRequire(import.meta.url);

const localNetwork = new net.BlockList();
for (const [address, prefix] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16]]) {
  localNetwork.addSubnet(address, prefix);
}
localNetwork.addAddress('::1', 'ipv6');
localNetwork.addSubnet('fc00::', 7, 'ipv6');
localNetwork.addSubnet('fe80::', 10, 'ipv6');

const CERTIFICATE_ERROR = /^(CERT_|ERR_TLS_CERT_|UNABLE_TO_(GET_ISSUER|VERIFY)|DEPTH_ZERO_|SELF_SIGNED_|INVALID_(CA|PURPOSE)$|HOSTNAME_MISMATCH$)/;

/**
 * fetch() only says "fetch failed" and keeps the reason in `cause`. Put it in the message,
 * which is what the log and the page show.
 *
 * @param {typeof fetch} send
 * @returns {typeof fetch}
 */
const withReason = (send) => async (url, options) => {
  try {
    return await send(url, options);
  } catch (error) {
    const reason = error?.cause?.code || error?.cause?.message;
    if (CERTIFICATE_ERROR.test(reason)) {
      error.message = `The certificate of ${new URL(url).host} is not accepted (${reason}), see "TLS Certificates" in CONFIG.md`;
    } else if (reason) {
      error.message += ` (${reason})`;
    }
    throw error;
  }
};

/**
 * How the local server sends requests. Throws if the setting is not valid.
 *
 * @param {{ url: string, username?: string, password?: string, bypass?: string[] }} [httpProxy]
 * @returns {{ proxy: string|null, usesProxy: (url: URL) => boolean, fetch: typeof fetch, request?: Function }}
 */
export function createOutgoing(httpProxy) {
  if (httpProxy == null) {
    return { proxy: null, usesProxy: () => false, fetch: withReason((...args) => globalThis.fetch(...args)) };
  }

  const { protocol, origin } = URL.canParse(httpProxy.url) ? new URL(httpProxy.url) : {};
  if (protocol !== 'http:' && protocol !== 'https:') throw new Error('httpProxy.url must be an http:// or https:// address');
  const { username, password = '' } = httpProxy;
  const bypass = (httpProxy.bypass || []).map((name) => name.toLowerCase());

  const usesProxy = ({ hostname }) => {
    const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const family = net.isIP(host);
    if (family) return !localNetwork.check(host, family === 6 ? 'ipv6' : 'ipv4');
    if (!host.includes('.') || host.endsWith('.local')) return false;
    return !bypass.some((name) => (name.startsWith('*.') ? host.endsWith(name.slice(1)) : host === name));
  };

  // Loaded only when needed: loading it can also change the built-in fetch()
  const { Agent, Dispatcher, ProxyAgent, fetch: fetchWith, request } = require('undici');
  const proxied = new ProxyAgent({
    uri: origin,
    token: username ? `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` : undefined,
    proxyTunnel: false, // plain HTTP needs no tunnel, and many proxies refuse one
  });
  const direct = new Agent();
  /** Decides for every request, so also after a redirect, which way it goes. */
  const dispatcher = new class extends Dispatcher {
    dispatch(options, handler) {
      return (usesProxy(new URL(options.origin)) ? proxied : direct).dispatch(options, handler);
    }
  }();

  return {
    proxy: origin,
    usesProxy,
    fetch: withReason((url, options) => fetchWith(url, { ...options, dispatcher })),
    request: (url, options) => request(url, { ...options, dispatcher }),
  };
}
