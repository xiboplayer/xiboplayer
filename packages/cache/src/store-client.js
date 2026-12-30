// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * StoreClient — Pure REST client for ContentStore
 *
 * Communicates with the proxy's /store/* endpoints via fetch().
 * No Service Worker dependency — works immediately after construction.
 *
 * Usage:
 *   const store = new StoreClient();
 *   const exists = await store.has('media', '123');
 *   const blob = await store.get('media', '123');
 *   await store.put('widget', 'layout/1/region/2/media/3', htmlBlob, 'text/html');
 *   await store.remove([{ type: 'media', id: '456' }]);
 *   const files = await store.list();
 */

import { createLogger } from '@xiboplayer/utils';

const log = createLogger('StoreClient');

export class StoreClient {
  /**
   * Check if a file exists in the store.
   * @param {string} type - 'media', 'layout', 'widget', 'static'
   * @param {string} id - File ID or path
   * @returns {Promise<boolean>}
   */
  async has(type, id) {
    try {
      const response = await fetch(`/store/${type}/${id}`, { method: 'HEAD' });
      if (response.status === 204) return false; // Not in store (no console error)
      if (response.status === 200) {
        // Incomplete chunked files return 200 with X-Store-Complete: false
        return response.headers.get('X-Store-Complete') !== 'false';
      }
      if (response.status === 404) return false;
      // Non-404 HTTP errors (500, 502, etc.) indicate proxy/store problems
      const err = new Error(`Store error: ${response.status}`);
      err.status = response.status;
      log.warn(`has(${type}/${id}): unexpected status ${response.status}`);
      throw err;
    } catch (error) {
      // Re-throw errors that are not simple network failures swallowed above
      // (includes HTTP errors we threw, AbortError, TypeError from fetch)
      if (error.status || error.name === 'AbortError' || error.name === 'TimeoutError') {
        throw error;
      }
      // Network errors (proxy unreachable) — log and re-throw so callers
      // can distinguish from "not cached" (which returns false)
      log.warn(`has(${type}/${id}): network error — ${error.message}`);
      throw error;
    }
  }

  /**
   * What the store already has of a file that should be downloaded.
   * @param {string} storeKey - Full key, e.g. 'player/api/v2/media/file/42.mp4'
   * @param {object} [wanted]
   * @param {string} [wanted.md5] - MD5 given by the CMS; another version does not count as stored
   * @param {number} [wanted.chunkSize] - Size of the chunks about to be requested
   * @returns {Promise<{complete: boolean, chunks: Set<number>}>} chunks: those already stored
   */
  async downloadState(storeKey, { md5, chunkSize } = {}) {
    const state = { complete: false, chunks: new Set() };
    const headers = {};
    if (md5) headers['X-Store-MD5'] = md5;
    if (chunkSize) headers['X-Store-Chunk-Size'] = String(chunkSize);
    try {
      const head = await fetch(`/store/${storeKey}`, { method: 'HEAD', headers });
      if (head.status !== 200) return state;
      // A partly downloaded file also answers 200, with this header
      state.complete = head.headers.get('X-Store-Complete') !== 'false';
      if (state.complete) return state;

      const response = await fetch(`/store/missing-chunks/${storeKey}`);
      const { missing, numChunks } = await response.json();
      for (let i = 0; i < numChunks; i++) {
        if (!missing.includes(i)) state.chunks.add(i);
      }
    } catch (error) {
      log.warn(`downloadState(${storeKey}): ${error.message}`);
    }
    return state;
  }

  /**
   * Get a file from the store as a Blob.
   * @param {string} type - 'media', 'layout', 'widget', 'static'
   * @param {string} id - File ID or path
   * @returns {Promise<Blob|null>}
   */
  async get(type, id) {
    try {
      const response = await fetch(`/store/${type}/${id}`);
      if (response.status === 204 || response.status === 404) {
        response.body?.cancel();
        return null;
      }
      if (!response.ok) {
        response.body?.cancel();
        throw new Error(`Failed to get file: ${response.status}`);
      }
      return await response.blob();
    } catch (error) {
      log.error('get error:', error.message);
      return null;
    }
  }

  /**
   * Store a file in the ContentStore.
   * @param {string} type - 'media', 'layout', 'widget', 'static'
   * @param {string} id - File ID or path
   * @param {Blob|ArrayBuffer|string} body - Content to store
   * @param {string} [contentType='application/octet-stream'] - MIME type
   * @returns {Promise<boolean>} true if stored successfully
   */
  async put(type, id, body, contentType = 'application/octet-stream') {
    try {
      const response = await fetch(`/store/${type}/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body,
      });
      response.body?.cancel();
      return response.ok;
    } catch (error) {
      log.error('put error:', error.message);
      return false;
    }
  }

  /**
   * Delete files from the store.
   * @param {Array<{type: string, id: string}>} files - Files to delete
   * @returns {Promise<{deleted: number, total: number}>}
   */
  async remove(files) {
    try {
      const response = await fetch('/store/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files }),
      });
      const result = await response.json();
      return { deleted: result.deleted || 0, total: result.total || files.length };
    } catch (error) {
      log.error('remove error:', error.message);
      return { deleted: 0, total: files.length };
    }
  }

  /**
   * List all files in the store.
   * @returns {Promise<Array<{id: string, type: string, size: number}>>}
   */
  async list() {
    try {
      const response = await fetch('/store/list');
      const data = await response.json();
      return data.files || [];
    } catch (error) {
      log.error('list error:', error.message);
      return [];
    }
  }
}
