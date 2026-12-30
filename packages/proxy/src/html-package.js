// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * HTML packages: web pages with everything they need in one .htz file, which is
 * a zip archive.
 *
 * The files are read from the archive when they are asked for, and never
 * written to disk. So a name in the archive cannot point outside of it, and
 * there is nothing to clean up when the archive is replaced or deleted.
 */
import { buffer } from 'stream/consumers';
import { pipeline } from 'stream/promises';
import zlib from 'zlib';
import { withoutTrailingSlashes } from '@xiboplayer/utils';

const END_SIZE = 22;
const MAX_COMMENT = 0xffff;
const MAX_LIST = 32 * 1024 * 1024;
// Files that archivers and systems add, and names that point outside of the package
const IGNORED = /(^|\/)(__MACOSX\/|\._|\.DS_Store$|Thumbs\.db$|desktop\.ini$|\.\.\/)/;

/** The package cannot be used as it is */
class PackageError extends Error {}

/** The bytes of a stored file from start to end, both included */
async function* readRange(store, key, { chunkSize }, start, end) {
  if (!chunkSize) {
    yield* store.getReadStream(key, { start, end });
    return;
  }
  for (let at = start; at <= end;) {
    const chunk = Math.floor(at / chunkSize);
    const last = Math.min(end, (chunk + 1) * chunkSize - 1);
    const stream = store.getChunkReadStream(key, chunk, { start: at % chunkSize, end: last % chunkSize });
    if (!stream) throw new Error('A part of the package was deleted');
    yield* stream;
    at = last + 1;
  }
}

function decodeName(bytes, isUtf8) {
  try {
    return new TextDecoder('utf-8', { fatal: !isUtf8 }).decode(bytes);
  } catch {
    return bytes.toString('latin1');
  }
}

/** The folder that all files are in, with its slash, or '' */
function commonFolder(names) {
  const folder = /^[^/]+\//.exec(names[0] || '')?.[0];
  return folder && names.every(name => name.startsWith(folder)) ? folder : '';
}

/**
 * List the files of an archive.
 * @param {number} size
 * @param {(start: number, length: number) => Promise<Buffer>} read
 * @returns {Promise<Map<string, object>>} name → where it is and how to read it
 */
async function listFiles(size, read) {
  const tail = await read(Math.max(size - END_SIZE - MAX_COMMENT, 0), Math.min(size, END_SIZE + MAX_COMMENT));
  let end = tail.length - END_SIZE;
  while (end >= 0 && !(tail.readUInt32LE(end) === 0x06054b50 && end + END_SIZE + tail.readUInt16LE(end + 20) === tail.length)) end--;
  if (end < 0) throw new PackageError('it is not a zip archive');

  const count = tail.readUInt16LE(end + 10);
  const listSize = tail.readUInt32LE(end + 12);
  const listStart = tail.readUInt32LE(end + 16);
  if (count === 0xffff || listStart === 0xffffffff) throw new PackageError('it is too large (zip64)');
  if (listStart + listSize > size || listSize > MAX_LIST) throw new PackageError('its list of files is damaged');

  const list = await read(listStart, listSize);
  const files = [];
  for (let i = 0, at = 0; i < count; i++) {
    if (at + 46 > list.length || list.readUInt32LE(at) !== 0x02014b50) throw new PackageError('its list of files is damaged');
    const flags = list.readUInt16LE(at + 8);
    const nameEnd = at + 46 + list.readUInt16LE(at + 28);
    const name = decodeName(list.subarray(at + 46, nameEnd), flags & 0x800).replaceAll('\\', '/').replace(/^(\.?\/)+/, '');
    if (name && !name.endsWith('/') && !IGNORED.test(name)) {
      files.push([name, {
        encrypted: Boolean(flags & 1),
        method: list.readUInt16LE(at + 10),
        crc: list.readUInt32LE(at + 16),
        packedSize: list.readUInt32LE(at + 20),
        size: list.readUInt32LE(at + 24),
        header: list.readUInt32LE(at + 42),
      }]);
    }
    at = nameEnd + list.readUInt16LE(at + 30) + list.readUInt16LE(at + 32);
  }

  // Often the folder was compressed and not what is in it
  const folder = commonFolder(files.map(([name]) => name));
  return new Map(files.map(([name, file]) => [name.slice(folder.length), file]));
}

/** The bytes from start to end of a compressed file; fails if they are not all there */
async function* unpack(packed, start, end) {
  const unpacked = zlib.createInflateRaw();
  // The loop below gets the errors. It leaves early once it has enough, which is none
  pipeline(packed, unpacked).catch(() => {});
  let at = 0;
  for await (const data of unpacked) {
    const wanted = data.subarray(Math.max(start - at, 0), end + 1 - at);
    if (wanted.length) yield wanted;
    at += data.length;
    if (at > end) return;
  }
  throw new Error('The file is shorter than announced');
}

/**
 * GET /html-package/{storedAs}/{file}
 *
 * @param {import('express').Express} app
 * @param {Object} options
 * @param {() => import('./content-store.js').ContentStore|null} options.getStore - It changes with the CMS
 * @param {(storedAs: string) => string} options.storeKey
 * @param {Function} options.startFileAnswer - Status and headers of an answer with a file or a part of it
 * @param {Object} options.log
 */
export function registerHtmlPackages(app, { getStore, storeKey, startFileAnswer, log }) {
  const lists = new Map(); // storedAs → { version, files } of the packages in use

  /** What is needed to read a package, or null if it is not (completely) there */
  function open(storedAs) {
    const store = getStore();
    const key = storeKey(storedAs);
    const info = /^[^/\\]+$/.test(storedAs) && store?.has(key);
    if (!info?.exists || (info.chunked && store.missingChunks(key).length > 0)) return null;
    const { size = 0, chunkSize, md5, createdAt } = info.metadata || {};
    const range = (start, end) => readRange(store, key, info.chunked ? { chunkSize } : {}, start, end);
    const read = async (start, length) => (length > 0 ? buffer(range(start, start + length - 1)) : Buffer.alloc(0));

    const version = `${md5}/${createdAt}/${size}`;
    if (lists.get(storedAs)?.version !== version) lists.set(storedAs, { version, files: listFiles(size, read) });
    return { files: lists.get(storedAs).files, range, read };
  }

  app.get('/html-package/:storedAs/{*file}', async (req, res) => {
    const { storedAs } = req.params;
    const requested = [req.params.file ?? ''].flat().join('/');
    const name = req.path.endsWith('/') ? `${withoutTrailingSlashes(requested)}/index.html` : requested;
    try {
      const archive = open(storedAs);
      const file = (await archive?.files)?.get(name.replace(/^\/+/, ''));
      if (!file) {
        log.warn(`HTML package ${storedAs}: ${archive ? `there is no ${name}` : 'not downloaded yet'}`);
        return res.status(404).end();
      }
      if (file.encrypted || ![0, 8].includes(file.method)) throw new PackageError(`${name} is encrypted or compressed in another way`);

      res.set({ ETag: `"${file.crc.toString(16)}-${file.size}"`, 'Cache-Control': 'no-cache' });
      if (req.fresh) return res.status(304).end();

      const header = await archive.read(file.header, 30);
      if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) throw new PackageError(`${name} is damaged`);
      const start = file.header + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);

      const type = res.type(name.split('/').pop()).get('Content-Type');
      const part = startFileAnswer(req, res, file.size, type);
      if (!part) return;
      if (part.end < part.start) return res.end();
      const bytes = file.method === 0
        ? archive.range(start + part.start, start + part.end)
        : unpack(archive.range(start, start + file.packedSize - 1), part.start, part.end);
      await pipeline(bytes, res);
    } catch (error) {
      if (error.code === 'ERR_STREAM_PREMATURE_CLOSE') return; // the page does not need it any more
      log.error(`HTML package ${storedAs} cannot be used: ${error.message}`);
      if (!(error instanceof PackageError)) lists.delete(storedAs); // it may work the next time
      if (res.headersSent) res.destroy();
      else res.status(error instanceof PackageError ? 422 : 500).end();
    }
  });
}
