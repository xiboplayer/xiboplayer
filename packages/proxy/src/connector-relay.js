// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Requests of data connector scripts.
 *
 * A browser only lets a page read answers of servers that allow it (CORS), and
 * most devices and many services do not. So the local server makes the request.
 *
 * Any page shown in a layout could call this too, and must not get to other
 * servers with it. So a request is only made if the server it goes to is named
 * in a data connector script that came from the CMS.
 */

import { readStart } from './commands.js';
import { FORWARDED_HEADER } from './local-access.js';

const TIMEOUT_MS = 30000;
const ANSWER_LIMIT = 5 * 1024 * 1024;
const SCRIPT_NAME = /^dataSet_\d+\.js$/;

/** The servers named in a script, as origins (https://api.example.com) */
export function scriptOrigins(script) {
  const origins = new Set();
  for (const [address] of script.matchAll(/https?:\/\/[^${}\s'"`\\/?#<>()]+/gi)) {
    if (URL.canParse(address)) origins.add(new URL(address).origin);
  }
  return origins;
}

/**
 * @param {import('express').Express} app
 * @param {(name: string) => string|null} readScript - Content of a script that came from the CMS
 * @param {typeof fetch} fetch
 * @param {{ info: Function, warn: Function }} log
 */
export function registerConnectorRelay(app, readScript, fetch, log) {
  app.post('/data-connector/request', async (req, res) => {
    const { script, url, method = 'GET', headers = {}, body } = req.body || {};
    const origin = URL.canParse(url) ? new URL(url).origin : null;
    const source = SCRIPT_NAME.test(script) ? readScript(script) : null;
    if (!origin || !source || !scriptOrigins(source).has(origin)) {
      log.warn(`Data connector request refused: ${origin} is not named in ${source ? script : 'a script of the CMS'}`);
      return res.status(403).json({ error: 'The script does not name this server' });
    }

    const options = { method, headers: { ...headers, [FORWARDED_HEADER]: '1' }, body };
    try {
      new Request(url, options); // throws if something is not valid
    } catch (_) {
      return res.status(400).json({ error: 'The request cannot be made' });
    }

    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const answer = await readStart(response, ANSWER_LIMIT);
      if (answer.truncated) throw new Error('The answer is too large');
      res.json({ status: response.status, body: answer.body });
    } catch (err) {
      const reason = err.name === 'TimeoutError' ? 'timeout' : err.cause?.code || err.message;
      log.warn(`Data connector request: ${method} ${origin} → ${reason}`); // the rest can hold keys
      res.status(502).json({ error: `The server did not answer (${reason})` });
    }
  });
}
