// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * ContentStore — Filesystem-backed content storage for @xiboplayer/proxy
 *
 * Stores all player content (media, layouts, widgets, static resources) on disk
 * so they survive Service Worker updates, browser cache eviction, and process
 * restarts. Every deployment (Electron, Chromium kiosk, deployed PWA server)
 * runs the proxy, making this the single durable storage layer.
 *
 * Implements the shared `ContentStore` protocol declared in
 * `@xiboplayer/cache` (see `FilesystemContentStore` for the fs-specific
 * extensions — getPath, getReadStream, getChunkReadStream, unmarkComplete,
 * getSize). The parallel browser backend is
 * `@xiboplayer/sw/content-store-browser`.
 *
 * File layout (mirrors CMS URL structure):
 *   {storeDir}/
 *     ${PLAYER_API}/
 *       media/42.bin                    — whole file (small media)
 *       media/42.meta.json              — { size, contentType, md5, createdAt }
 *       media/456/chunk-0.bin           — chunked file directory (large media)
 *       media/456/meta.json             — { size, numChunks, chunkSize, complete }
 *       dependencies/fonts.css.bin      — dependency files (by filename)
 *       dependencies/Aileron.otf.bin
 *     widget/...                        — widget HTML (legacy path)
 *
 * @implements {import('@xiboplayer/cache').FilesystemContentStore}
 */

import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { createLogger } from '@xiboplayer/utils';

const log = createLogger('ContentStore');

/**
 * Turn a store key into a path relative to the store.
 * Accepts CMS URL paths (${PLAYER_API}/media/42) and strips leading slashes.
 * A key never leads out of the store: one that would is refused, and Express
 * answers 400 because of the error's status.
 * @param {string} key
 * @returns {string}
 */
export function keyToRelative(key) {
  if (key.includes('\0') || key.split(/[/\\]/).includes('..')) {
    throw Object.assign(new Error('Invalid store key'), { status: 400 });
  }
  return key.replace(/^\/+/, '');
}

export class ContentStore {
  /**
   * @param {string} storeDir — absolute path to store root (e.g. ~/.local/share/xiboplayer/electron/media)
   */
  constructor(storeDir) {
    this.storeDir = storeDir;
    /** @type {Set<string>} Paths currently being written (prevents concurrent writes to same chunk) */
    this._writeLocks = new Set();
  }

  /**
   * Path of something in the store.
   * Invariant: no path this class reads, writes or deletes is outside storeDir.
   */
  _inStore(...parts) {
    const root = path.resolve(this.storeDir);
    const full = path.resolve(root, ...parts);
    if (!full.startsWith(root + path.sep)) {
      throw Object.assign(new Error('Path outside the store'), { status: 400 });
    }
    return full;
  }

  /** Check if a chunk write is currently in progress */
  isWriteLocked(key, chunkIndex) {
    const lockKey = chunkIndex != null ? this._chunkPath(key, chunkIndex) : this._filePath(key);
    return this._writeLocks.has(lockKey);
  }

  /** Ensure the store directory exists */
  init() {
    fs.mkdirSync(this.storeDir, { recursive: true });
    log.info(`Initialized: ${this.storeDir}`);
  }

  // ── Path helpers ──────────────────────────────────────────────────

  /** Absolute path for a whole file */
  _filePath(key) {
    return this._inStore(keyToRelative(key) + '.bin');
  }

  /** Absolute path for metadata sidecar */
  _metaPath(key) {
    const rel = keyToRelative(key);
    // Chunked files store meta inside the directory
    const chunkDir = this._inStore(rel);
    if (fs.existsSync(chunkDir) && fs.statSync(chunkDir).isDirectory()) {
      return path.join(chunkDir, 'meta.json');
    }
    return this._inStore(rel + '.meta.json');
  }

  /** Absolute path for a chunk */
  _chunkPath(key, chunkIndex) {
    return this._inStore(keyToRelative(key), `chunk-${chunkIndex}.bin`);
  }

  /** Absolute path for chunk metadata */
  _chunkMetaPath(key) {
    return this._inStore(keyToRelative(key), 'meta.json');
  }

  // ── Metadata files ────────────────────────────────────────────────

  /**
   * Read a metadata file. One that is damaged (power cut, full disk) counts as
   * absent, so that the content is downloaded again.
   * @returns {object|null}
   */
  _readMeta(metaPath) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      return meta && typeof meta === 'object' ? meta : null;
    } catch {
      return null;
    }
  }

  /**
   * Write a metadata file next to its place. The returned function puts it in
   * place, in one step and without needing disk space.
   */
  _prepareMeta(metaPath, meta) {
    const tmpPath = `${metaPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(meta));
    return () => fs.renameSync(tmpPath, metaPath);
  }

  /** Metadata of a chunked file after one more chunk */
  _mergeChunkMeta(existing, metadata) {
    const merged = { ...existing, ...metadata, updatedAt: Date.now() };
    if (!merged.createdAt) merged.createdAt = Date.now();
    return merged;
  }

  // ── Existence checks ──────────────────────────────────────────────

  /**
   * Check if a file exists on disk (whole or chunked).
   * @param {string} key
   * @returns {{ exists: boolean, chunked: boolean, metadata: object|null }}
   */
  has(key) {
    // Check whole file first
    if (fs.existsSync(this._filePath(key))) {
      return { exists: true, chunked: false, metadata: this.getMetadata(key) };
    }
    // Check chunked directory
    const metadata = this._readMeta(this._chunkMetaPath(key));
    if (metadata) return { exists: true, chunked: true, metadata };
    return { exists: false, chunked: false, metadata: null };
  }

  /** Check if a specific chunk exists */
  hasChunk(key, chunkIndex) {
    return fs.existsSync(this._chunkPath(key, chunkIndex));
  }

  /**
   * Return indices of missing chunks for a chunked file.
   * @param {string} key
   * @returns {number[]} — empty if not chunked or all chunks present
   */
  missingChunks(key) {
    const meta = this._readMeta(this._chunkMetaPath(key));
    if (!meta?.numChunks) return [];
    const missing = [];
    for (let i = 0; i < meta.numChunks; i++) {
      if (!fs.existsSync(this._chunkPath(key, i))) missing.push(i);
    }
    return missing;
  }

  // ── Read operations ───────────────────────────────────────────────

  /**
   * Get the absolute path for serving a whole file
   * @returns {string|null}
   */
  getPath(key) {
    const fp = this._filePath(key);
    return fs.existsSync(fp) ? fp : null;
  }

  /**
   * Get a ReadStream for a file, optionally with byte range.
   * Works for both whole files and assembled chunk reads.
   * @param {string} key
   * @param {{ start?: number, end?: number }} [range]
   * @returns {fs.ReadStream|null}
   */
  getReadStream(key, range) {
    const fp = this._filePath(key);
    if (!fs.existsSync(fp)) return null;
    const opts = {};
    if (range) {
      if (range.start != null) opts.start = range.start;
      if (range.end != null) opts.end = range.end;
    }
    return fs.createReadStream(fp, opts);
  }

  /**
   * Get a ReadStream for a specific chunk
   * @param {string} key
   * @param {number} chunkIndex
   * @param {{ start?: number, end?: number }} [range]
   * @returns {fs.ReadStream|null}
   */
  getChunkReadStream(key, chunkIndex, range) {
    const cp = this._chunkPath(key, chunkIndex);
    if (!fs.existsSync(cp)) return null;
    const opts = {};
    if (range) {
      if (range.start != null) opts.start = range.start;
      if (range.end != null) opts.end = range.end;
    }
    return fs.createReadStream(cp, opts);
  }

  /**
   * MD5 of all chunks of a file together
   * @param {string} key
   * @returns {Promise<string>}
   */
  async hashChunks(key) {
    const { numChunks } = this._readMeta(this._chunkMetaPath(key)) || {};
    const hash = createHash('md5');
    for (let i = 0; i < numChunks; i++) {
      for await (const piece of fs.createReadStream(this._chunkPath(key, i))) hash.update(piece);
    }
    return hash.digest('hex');
  }

  /**
   * Read metadata for a file
   * @param {string} key
   * @returns {object|null}
   */
  getMetadata(key) {
    // Whole-file metadata first, then chunked
    return this._readMeta(this._inStore(keyToRelative(key) + '.meta.json'))
      || this._readMeta(this._chunkMetaPath(key));
  }

  // ── Write operations ──────────────────────────────────────────────

  /**
   * Store a whole file atomically (write .tmp, rename).
   * @param {string} key
   * @param {Buffer} buffer
   * @param {object} metadata — { contentType, size, md5, fromCms }. fromCms: this server
   *   got the content from the CMS itself, so no page can have made it up.
   */
  put(key, buffer, metadata) {
    const fp = this._filePath(key);
    const metaPath = this._inStore(keyToRelative(key) + '.meta.json');
    const tmpPath = fp + '.tmp';

    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, fp);

    const meta = {
      size: buffer.byteLength,
      contentType: metadata.contentType || 'application/octet-stream',
      md5: metadata.md5 || null,
      fromCms: metadata.fromCms === true,
      createdAt: Date.now(),
    };
    this._prepareMeta(metaPath, meta)();
  }

  /**
   * Store a single chunk atomically.
   * Creates the chunk directory and writes metadata on first chunk.
   * @param {string} key
   * @param {number} chunkIndex
   * @param {Buffer} buffer
   * @param {object} [metadata] — full file metadata (written on first call)
   */
  putChunk(key, chunkIndex, buffer, metadata) {
    const cp = this._chunkPath(key, chunkIndex);
    const tmpPath = cp + '.tmp';

    fs.mkdirSync(path.dirname(cp), { recursive: true });
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, cp);

    // Write/update metadata if provided
    if (metadata) {
      const metaPath = this._chunkMetaPath(key);
      this._prepareMeta(metaPath, this._mergeChunkMeta(this._readMeta(metaPath), metadata))();
    }
  }

  /**
   * Mark a chunked file as complete.
   * Called after all chunks are stored.
   * @param {string} key
   */
  markComplete(key) {
    const metaPath = this._chunkMetaPath(key);
    const meta = this._readMeta(metaPath);
    if (!meta) return;
    meta.complete = true;
    meta.completedAt = Date.now();
    this._prepareMeta(metaPath, meta)();
  }

  /**
   * Unmark a chunked file as complete (keeps all chunks on disk).
   * Used when missing chunks are detected — allows re-download of only missing chunks.
   * @param {string} key
   * @returns {boolean} true if the file was unmarked
   */
  unmarkComplete(key) {
    const metaPath = this._chunkMetaPath(key);
    const meta = this._readMeta(metaPath);
    if (!meta) return false;
    delete meta.complete;
    delete meta.completedAt;
    this._prepareMeta(metaPath, meta)();
    return true;
  }

  /**
   * Create a temp write stream for streaming data to disk.
   * Returns a WriteStream and a commit() function that atomically
   * renames the temp file and writes metadata.
   *
   * @param {string} key
   * @param {number|null} chunkIndex — null for whole file, number for chunk
   * @returns {{ writeStream: fs.WriteStream, commit: (metadata: object) => void }}
   */
  /**
   * Create a temp-write handle for atomically writing a file or chunk.
   * Returns null if a write is already in progress for this path (prevents
   * concurrent writes to the same chunk — race condition #1).
   *
   * @returns {{ writeStream, commit, abort } | null}
   */
  createTempWrite(key, chunkIndex) {
    let finalPath;
    if (chunkIndex != null) {
      finalPath = this._chunkPath(key, chunkIndex);
    } else {
      finalPath = this._filePath(key);
    }

    // Acquire write lock — reject concurrent writes to same path
    if (this._writeLocks.has(finalPath)) {
      return null;
    }
    const tmpPath = finalPath + '.tmp';
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    this._writeLocks.add(finalPath); // last: an error above must not leave it locked
    const writeStream = fs.createWriteStream(tmpPath);
    // Prevent unhandled error crashes (caller attaches its own error handler)
    writeStream.on('error', () => {});

    // Once finished, the path may already belong to the next writer
    let finished = false;
    const finish = () => {
      finished = true;
      this._writeLocks.delete(finalPath);
    };
    const abort = () => {
      if (finished) return;
      finish();
      try { fs.unlinkSync(tmpPath); } catch {}
    };

    const commit = (metadata) => {
      if (finished) throw new Error('Write was aborted');
      try {
        let replaceMeta;
        if (chunkIndex != null) {
          // Write/update chunk metadata
          const metaPath = this._chunkMetaPath(key);
          const existing = this._readMeta(metaPath);
          // Chunks without readable metadata may belong to another version
          if (!existing) this._deleteChunks(key);
          replaceMeta = this._prepareMeta(metaPath, this._mergeChunkMeta(existing, metadata));
        } else {
          const metaPath = this._inStore(keyToRelative(key) + '.meta.json');
          replaceMeta = this._prepareMeta(metaPath, {
            size: metadata.size || 0,
            contentType: metadata.contentType || 'application/octet-stream',
            md5: metadata.md5 || null,
            fromCms: metadata.fromCms === true,
            createdAt: Date.now(),
          });
        }
        fs.renameSync(tmpPath, finalPath);
        replaceMeta();
      } finally {
        abort(); // releases the lock; the temp file is gone unless this failed
      }
    };

    return { writeStream, commit, abort };
  }

  /** Delete the finished chunks of a file, not those being written */
  _deleteChunks(key) {
    const dir = this._inStore(keyToRelative(key));
    for (const name of fs.readdirSync(dir)) {
      if (/^chunk-\d+\.bin$/.test(name)) fs.unlinkSync(path.join(dir, name));
    }
  }

  // ── Delete operations ─────────────────────────────────────────────

  /**
   * Delete a file (whole file + metadata, or chunk dir + metadata)
   * @param {string} key
   * @returns {boolean} true if something was deleted
   */
  delete(key) {
    let deleted = false;

    // Whole file
    const fp = this._filePath(key);
    if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
      deleted = true;
    }
    const metaPath = this._inStore(keyToRelative(key) + '.meta.json');
    if (fs.existsSync(metaPath)) {
      fs.unlinkSync(metaPath);
      deleted = true;
    }

    // Chunk directory
    const chunkDir = this._inStore(keyToRelative(key));
    if (fs.existsSync(chunkDir) && fs.statSync(chunkDir).isDirectory()) {
      fs.rmSync(chunkDir, { recursive: true, force: true });
      deleted = true;
    }

    return deleted;
  }

  // ── Store statistics ───────────────────────────────────────────────

  /**
   * Get total store size on disk (bytes).
   * Walks the store directory recursively.
   */
  getSize() {
    return this._dirSize(this.storeDir);
  }

  _dirSize(dir) {
    if (!fs.existsSync(dir)) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += this._dirSize(fp);
      } else {
        total += fs.statSync(fp).size;
      }
    }
    return total;
  }

  /**
   * List all stored files with metadata.
   * Recursively walks the store directory to support deep key structures
   * (e.g. ${PLAYER_API}/media/42.bin).
   * @returns {Array<{ key: string, type: string, id: string, size: number, cachedAt: number, chunked: boolean }>}
   */
  list() {
    const files = [];
    if (!fs.existsSync(this.storeDir)) return files;
    this._walk(this.storeDir, '', files);
    return files;
  }

  /**
   * Recursive walk for list(). Detects .bin files and chunk directories.
   * @param {string} dir - Current directory path
   * @param {string} relPath - Relative path from storeDir
   * @param {Array} files - Accumulator
   */
  _walk(dir, relPath, files) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.endsWith('.meta.json') || entry.name.endsWith('.tmp')) continue;

      const entryRel = relPath ? `${relPath}/${entry.name}` : entry.name;
      const entryPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        // Check if this is a chunk directory (has meta.json inside)
        const chunkMeta = path.join(entryPath, 'meta.json');
        if (fs.existsSync(chunkMeta)) {
          const key = entryRel;
          const meta = this.getMetadata(key);
          // Extract type and id from the key path
          const parts = key.split('/');
          const id = parts[parts.length - 1];
          const type = parts.slice(0, -1).join('/');
          files.push({
            key, type, id,
            size: meta?.size || 0,
            cachedAt: meta?.createdAt || 0,
            chunked: true,
            complete: meta?.complete || false,
          });
        } else {
          // Recurse into subdirectory
          this._walk(entryPath, entryRel, files);
        }
      } else if (entry.name.endsWith('.bin')) {
        const key = entryRel.replace(/\.bin$/, '');
        const meta = this.getMetadata(key);
        const parts = key.split('/');
        const id = parts[parts.length - 1];
        const type = parts.slice(0, -1).join('/');
        files.push({
          key, type, id,
          size: meta?.size || fs.statSync(entryPath).size,
          cachedAt: meta?.createdAt || 0,
          chunked: false,
          complete: true,
        });
      }
    }
  }
}
