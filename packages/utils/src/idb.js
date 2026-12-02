// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Shared IndexedDB open helper — avoids duplicating the open/upgrade
 * boilerplate across stats, core, and config packages.
 *
 * @param {string} dbName - Database name
 * @param {number} version - Schema version
 * @param {string} storeName - Object store to create on upgrade
 * @param {Object} [options]
 * @param {string} [options.keyPath] - Key path for the store (auto-increment if set)
 * @param {string} [options.indexName] - Index to create on the store
 * @param {string} [options.indexKey] - Key for the index
 * @returns {Promise<IDBDatabase>}
 */
export function openIDB(dbName, version, storeName, options = {}) {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB not available'));
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) {
        const storeOpts = options.keyPath
          ? { keyPath: options.keyPath, autoIncrement: true }
          : undefined;
        const store = db.createObjectStore(storeName, storeOpts);
        if (options.indexName && options.indexKey) {
          store.createIndex(options.indexName, options.indexKey, { unique: false });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Query records from an IndexedDB index with a cursor, up to a limit.
 * @param {IDBDatabase} db - IndexedDB database instance
 * @param {string} storeName - Object store name
 * @param {string} indexName - Index name
 * @param {any} value - Key to query (passed to openCursor)
 * @param {number} limit - Maximum records to return
 * @returns {Promise<Array>}
 */
export function queryByIndex(db, storeName, indexName, value, limit) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([storeName], 'readonly');
    const index = tx.objectStore(storeName).index(indexName);
    const request = index.openCursor(value);
    const results = [];

    request.onsuccess = (event) => {
      const cursor = event.target.result;
      if (cursor && results.length < limit) {
        results.push(cursor.value);
        cursor.continue();
      } else {
        resolve(results);
      }
    };
    request.onerror = () => reject(new Error(`Index query failed: ${request.error}`));
  });
}

/**
 * Delete records by ID from an IndexedDB object store.
 * @param {IDBDatabase} db - IndexedDB database instance
 * @param {string} storeName - Object store name
 * @param {Array} ids - Array of record IDs to delete
 * @returns {Promise<number>} Number of deleted records
 */
export function deleteByIds(db, storeName, ids) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([storeName], 'readwrite');
    const store = tx.objectStore(storeName);
    let deleted = 0;

    for (const id of ids) {
      if (id) {
        const req = store.delete(id);
        req.onsuccess = () => { deleted++; };
        req.onerror = () => { /* individual delete failed — tx.onerror handles fatal */ };
      }
    }

    tx.oncomplete = () => resolve(deleted);
    tx.onerror = () => reject(new Error(`Delete failed: ${tx.error}`));
  });
}

/**
 * Count records in an IndexedDB index that match a key or key range.
 * @param {IDBDatabase} db - IndexedDB database instance
 * @param {string} storeName - Object store name
 * @param {string} indexName - Index name
 * @param {any} value - Key or IDBKeyRange to count
 * @returns {Promise<number>}
 */
export function countByIndex(db, storeName, indexName, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([storeName], 'readonly');
    const request = tx.objectStore(storeName).index(indexName).count(value);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error(`Index count failed: ${request.error}`));
  });
}

/**
 * Keep at most `maxEntries` records in an object store by deleting the
 * oldest ones. Intended for auto-increment stores, where primary key order
 * equals insertion order. Deletes with a single key range, so trimming a
 * large backlog does not issue one request per record.
 * @param {IDBDatabase} db - IndexedDB database instance
 * @param {string} storeName - Object store name
 * @param {number} maxEntries - Number of newest records to keep
 * @returns {Promise<number>} Number of deleted records
 */
export function trimOldest(db, storeName, maxEntries) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([storeName], 'readwrite');
    const store = tx.objectStore(storeName);
    let excess = 0;

    const countReq = store.count();
    countReq.onsuccess = () => {
      excess = Math.max(0, countReq.result - Math.max(0, maxEntries));
      if (excess === 0) return;

      // Skip the `excess` oldest keys; the cursor then points at the
      // oldest record to keep. Everything below that key is deleted.
      let skipped = false;
      const cursorReq = store.openKeyCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!skipped) {
          skipped = true;
          if (cursor) cursor.advance(excess);
          return;
        }
        if (cursor) {
          store.delete(IDBKeyRange.upperBound(cursor.key, true));
        } else {
          store.clear();
        }
      };
    };

    tx.oncomplete = () => resolve(excess);
    tx.onerror = () => reject(new Error(`Trim failed: ${tx.error}`));
  });
}
