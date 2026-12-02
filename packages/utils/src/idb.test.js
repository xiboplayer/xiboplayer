// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Tests for the shared IndexedDB helpers
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openIDB, countByIndex, trimOldest } from './idb.js';

const STORE = 'items';

function addAll(db, records) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE], 'readwrite');
    const store = tx.objectStore(STORE);
    for (const r of records) store.add(r);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function getAll(db) {
  return new Promise((resolve, reject) => {
    const req = db.transaction([STORE], 'readonly').objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe('idb helpers', () => {
  let db;
  let dbName;
  let counter = 0;

  beforeEach(async () => {
    dbName = `idb-helpers-test-${++counter}`;
    db = await openIDB(dbName, 1, STORE, {
      keyPath: 'id',
      indexName: 'submitted',
      indexKey: 'submitted',
    });
  });

  afterEach(() => {
    db.close();
    indexedDB.deleteDatabase(dbName);
  });

  const records = (n, submitted = 0) =>
    Array.from({ length: n }, (_, i) => ({ seq: i, submitted }));

  describe('trimOldest', () => {
    it('keeps the newest maxEntries records and deletes the rest', async () => {
      await addAll(db, records(10));

      const deleted = await trimOldest(db, STORE, 4);

      expect(deleted).toBe(6);
      const left = await getAll(db);
      expect(left.map(r => r.seq)).toEqual([6, 7, 8, 9]);
    });

    it('does nothing when the store is within the limit', async () => {
      await addAll(db, records(3));

      const deleted = await trimOldest(db, STORE, 5);

      expect(deleted).toBe(0);
      expect((await getAll(db)).length).toBe(3);
    });

    it('does nothing on an empty store', async () => {
      expect(await trimOldest(db, STORE, 5)).toBe(0);
    });

    it('clears the store when maxEntries is 0', async () => {
      await addAll(db, records(5));

      const deleted = await trimOldest(db, STORE, 0);

      expect(deleted).toBe(5);
      expect((await getAll(db)).length).toBe(0);
    });

    it('trims by insertion order, regardless of the submitted flag', async () => {
      await addAll(db, [...records(3, 0), ...records(3, 1)]);

      await trimOldest(db, STORE, 2);

      const left = await getAll(db);
      expect(left.map(r => r.submitted)).toEqual([1, 1]);
    });
  });

  describe('countByIndex', () => {
    it('counts the records matching an index key', async () => {
      await addAll(db, [...records(4, 0), ...records(2, 1)]);

      expect(await countByIndex(db, STORE, 'submitted', IDBKeyRange.only(0))).toBe(4);
      expect(await countByIndex(db, STORE, 'submitted', IDBKeyRange.only(1))).toBe(2);
    });
  });
});
