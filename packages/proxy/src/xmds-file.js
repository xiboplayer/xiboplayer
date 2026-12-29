// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
/**
 * Downloads over SOAP, for a CMS that does not send files over HTTP
 * (SENDFILE_MODE off, download="xmds" in the list of required files).
 *
 * The player page passes what the CMS lists; the result is a Response like
 * that of fetch(), so the file takes the same way into the store.
 */

import { Readable } from 'node:stream';
import { unescapeXml } from './commands.js';

const PIECE_BYTES = 1024 * 1024;
const ATTEMPTS = 3;
const TYPES = ['media', 'layout', 'dependency'];

/**
 * Read the X-Cms-Get-File header, set by XmdsClient as `cmsGetFile`.
 * Throws if it is not valid.
 * @returns {{ type: string, id: string, size: number, fileType?: string, hardwareKey: string }}
 */
export function parseGetFileHeader(header) {
  const file = JSON.parse(decodeURIComponent(header));
  const { type, id } = file;
  // Only dependencies have ids that are not numbers
  if (!TYPES.includes(type) || !(type === 'dependency' ? id : /^-?\d+$/.test(id))) throw new Error('Not a file');
  return { ...file, size: Number(file.size) || 0 };
}

const escapeXml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The SOAP call for one piece of a file */
function buildCall(cms, file, offset, size) {
  const params = { serverKey: ['string', cms.cmsKey], hardwareKey: ['string', file.hardwareKey] };
  const dependency = file.type === 'dependency';
  if (dependency) Object.assign(params, { fileType: ['string', file.fileType], id: ['string', file.id] });
  else Object.assign(params, { fileId: ['int', file.id], fileType: ['string', file.type] });
  // "chuckSize" is how the CMS spells it in GetFile
  Object.assign(params, { chunkOffset: ['double', offset], [dependency ? 'chunkSize' : 'chuckSize']: ['double', size] });

  const method = dependency ? 'GetDependency' : 'GetFile';
  const elements = Object.entries(params).map(([name, [type, value]]) => `<${name} xsi:type="xsd:${type}">${escapeXml(value)}</${name}>`);
  return {
    url: `${cms.cmsUrl}/xmds.php?v=${dependency ? 7 : 5}&method=${method}`,
    body: `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="urn:xmds" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
<soap:Body soap:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><tns:${method}>${elements.join('')}</tns:${method}></soap:Body>
</soap:Envelope>`,
  };
}

/** Fetch one piece. `onData` reports progress: a piece can take a while on a slow link. */
async function fetchPiece(cms, file, offset, size, { fetch, headers, signal, onData }) {
  const { url, body } = buildCall(cms, file, offset, size);
  const response = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'text/xml; charset=utf-8' }, body, signal });
  const parts = [];
  for await (const part of response.body) {
    onData();
    parts.push(part);
  }
  const xml = Buffer.concat(parts).toString('latin1'); // the content is base64
  const content = /<file\b[^>]*>([^<]*)<\/file>/.exec(xml);
  if (response.ok && content) return Buffer.from(content[1], 'base64');

  const fault = /<faultstring\b[^>]*>([^<]*)</.exec(xml);
  const error = new Error(fault ? unescapeXml(fault[1]) : `CMS answered ${response.status}`);
  error.final = !!fault; // the CMS has decided: asking again does not help
  throw error;
}

async function fetchPieceRetrying(cms, file, offset, size, options) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchPiece(cms, file, offset, size, options);
    } catch (err) {
      if (err.final || options.signal.aborted || attempt === ATTEMPTS) throw err;
      await new Promise((resolve) => { setTimeout(resolve, 100 * 4 ** (attempt - 1)); });
    }
  }
}

/**
 * Fetch a file or a part of it.
 *
 * @param {{ cmsUrl: string, cmsKey: string }} cms
 * @param {ReturnType<typeof parseGetFileHeader>} file
 * @param {{ start: number, end: number }|null} range
 * @param {{ fetch: typeof fetch, headers: object, signal: AbortSignal, onData: () => void, contentType: string }} options
 * @returns {Promise<Response>} 206 for a range, else 200
 */
export async function fetchXmdsFile(cms, file, range, options) {
  const start = range?.start ?? 0;
  const until = range ? range.end + 1 : file.size;
  const pieceAt = (offset) => fetchPieceRetrying(cms, file, offset, Math.min(PIECE_BYTES, until - offset || PIECE_BYTES), options);

  // The first piece decides whether there is an answer at all
  const first = await pieceAt(start);
  async function* content() {
    yield first;
    if (file.type === 'layout') return; // always sent whole
    for (let offset = start + first.length; offset < until;) {
      const piece = await pieceAt(offset);
      if (piece.length === 0) throw new Error('The CMS sent less than it announced');
      yield piece;
      offset += piece.length;
    }
  }

  const headers = { 'Content-Type': options.contentType };
  if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${file.size}`;
  return new Response(Readable.toWeb(Readable.from(content())), { status: range ? 206 : 200, headers });
}
