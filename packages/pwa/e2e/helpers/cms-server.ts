// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * A CMS that listens on a port of its own, so that a test can really stop it.
 *
 * Unlike mock-cms.ts, it serves files: two scheduled layouts, one with an image
 * and one with a video. The video is 105 MB, so that it is kept in chunks as the
 * big ones are, and all its pictures are at the end, after an empty index: it
 * plays only if the ranges of the first and of the last chunk are right.
 * It was made with
 *   ffmpeg -f lavfi -i testsrc=size=96x54:rate=10:duration=4 -c:v libvpx -b:v 20k \
 *     -g 10 -reserve_index_space 105000000 clip.webm
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import { brotliDecompressSync } from 'zlib';
import { extractAction, soapEnvelope } from './mock-cms';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PWA_DIST = path.resolve(__dirname, '../../dist');
const PLAYER_API = '/player/api/v2';

export const IMAGE_LAYOUT = 101;
export const VIDEO_LAYOUT = 102;
const LAYOUT_SECONDS = 3;

const IMAGE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const VIDEO = brotliDecompressSync(readFileSync(path.resolve(__dirname, '../fixtures/clip.webm.br')));

interface CmsFile { type: string; id: number; name: string; fileType: string; mime: string; body: Buffer }

function layout(id: number, type: string, fileId: number, uri: string): CmsFile {
  const body = Buffer.from(`<?xml version="1.0"?>
<layout schemaVersion="3" width="1920" height="1080" bgcolor="#000000">
  <region id="${id}1" width="1920" height="1080" top="0" left="0">
    <media id="${id}2" type="${type}" duration="${LAYOUT_SECONDS}" useDuration="1" render="native" fileId="${fileId}">
      <options><uri>${uri}</uri><mute>1</mute></options>
    </media>
  </region>
</layout>`);
  return { type: 'layout', id, name: `${id}.xlf`, fileType: 'L', mime: 'text/xml', body };
}

const FILES: CmsFile[] = [
  { type: 'media', id: 11, name: 'picture.png', fileType: 'M', mime: 'image/png', body: IMAGE },
  { type: 'media', id: 12, name: 'clip.webm', fileType: 'M', mime: 'video/webm', body: VIDEO },
  layout(IMAGE_LAYOUT, 'image', 11, 'picture.png'),
  layout(VIDEO_LAYOUT, 'video', 12, 'clip.webm'),
];

const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
};

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');

function soapResult(action: string, cmsUrl: string): string {
  switch (action) {
    case 'RegisterDisplay':
      return `<display status="0" code="READY" message="Display is active and ready to start."><collectInterval>300</collectInterval><latitude>1</latitude><longitude>1</longitude></display>`;
    case 'RequiredFiles':
      return `<files>${FILES.map((f) => {
        const md5 = createHash('md5').update(f.body).digest('hex');
        const url = `${cmsUrl}/xmds.php?file=${f.name}&amp;type=${f.fileType}&amp;itemId=${f.id}`;
        return `<file type="${f.type}" id="${f.id}" size="${f.body.length}" md5="${md5}" download="http" path="${url}" saveAs="${f.name}" fileType="${f.fileType}"/>`;
      }).join('')}</files>`;
    case 'Schedule':
      return `<schedule>${[IMAGE_LAYOUT, VIDEO_LAYOUT].map((id) =>
        `<layout file="${id}" fromdt="${day(-1)}" todt="${day(30)}" scheduleid="${id}" priority="0"/>`,
      ).join('')}<default file="${IMAGE_LAYOUT}"/></schedule>`;
    default:
      return 'true';
  }
}

/** Answer with the file, or with the part of it that the request asks for. */
function sendFile(req: IncomingMessage, res: ServerResponse, mime: string, body: Buffer) {
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
  res.writeHead(range ? 206 : 200, {
    'Content-Type': mime,
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    ...(range && { 'Content-Range': `bytes ${start}-${end}/${body.length}` }),
  });
  res.end(req.method === 'HEAD' ? undefined : body.subarray(start, end + 1));
}

async function answer(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  if (url.pathname === '/xmds.php') {
    if (url.searchParams.has('file')) {
      const file = FILES.find((f) => f.name === url.searchParams.get('file'));
      if (file) return sendFile(req, res, file.mime, file.body);
    } else {
      let body = '';
      for await (const part of req) body += part;
      const action = extractAction(body) ?? '';
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      return res.end(soapEnvelope(`<${action}Response xmlns="urn:xmds"><${action}Result><![CDATA[${
        soapResult(action, url.origin)}]]></${action}Result></${action}Response>`));
    }
  }
  const file = FILES.find((f) => url.pathname === (f.type === 'layout'
    ? `${PLAYER_API}/layouts/${f.id}` : `${PLAYER_API}/media/file/${f.name}`));
  if (file) return sendFile(req, res, file.mime, file.body);

  if (url.pathname.startsWith('/player/') && !url.pathname.startsWith(PLAYER_API)) {
    const name = path.join(PWA_DIST, url.pathname.slice('/player'.length).replace(/\/$/, '/index.html'));
    try {
      if (name.startsWith(PWA_DIST + path.sep)) return sendFile(req, res, MIME[path.extname(name)] ?? 'application/octet-stream', readFileSync(name));
    } catch { /* not there: 404 */ }
  }
  res.writeHead(404).end();
}

export interface CmsServer {
  port: number;
  /** Requests received, as `METHOD /path` */
  requests: string[];
  /** Stop listening and drop the open connections. */
  stop(): Promise<void>;
}

export async function startCms(): Promise<CmsServer> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    answer(req, res).catch((err) => res.destroy(err));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    stop: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
