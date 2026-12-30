// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ContentStore } from './content-store.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

describe('ContentStore', () => {
  let store;
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'content-store-test-'));
    store = new ContentStore(tmpDir);
    store.init();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('keys', () => {
    it.each(['../out', 'media/../../out', '/media/..', 'media\\..\\..\\out', 'media/a\0b'])('refuses %j', (key) => {
      expect(() => store.put(key, Buffer.from('x'), { contentType: 'text/plain', size: 1 })).toThrow('Invalid store key');
      expect(() => store.has(key)).toThrow('Invalid store key');
      expect(() => store.delete(key)).toThrow('Invalid store key');
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    });

    it('never gives a path outside its folder', () => {
      expect(store._inStore('media/file/1.bin')).toBe(path.join(tmpDir, 'media/file/1.bin'));
      for (const parts of [['..'], ['../other.bin'], ['media', '../../other.bin'], ['/etc/passwd'], ['']]) {
        expect(() => store._inStore(...parts)).toThrow('Path outside the store');
      }
    });

    it('accepts names that only contain dots', () => {
      store.put('media/file/a..b.png', Buffer.from('x'), { contentType: 'image/png', size: 1 });
      expect(store.has('media/file/a..b.png').exists).toBe(true);
    });
  });

  describe('put/has/get', () => {
    it('should store and retrieve a buffer', () => {
      const key = 'media/file/test.png';
      const data = Buffer.from('PNG image data');
      store.put(key, data, { contentType: 'image/png', size: data.length });

      expect(store.has(key).exists).toBe(true);
      expect(fs.existsSync(store.getPath(key))).toBe(true);
    });

    it('should return false for non-existent key', () => {
      expect(store.has('media/file/nope.png').exists).toBe(false);
    });

    it('should store metadata alongside content', () => {
      const key = 'media/file/test.mp4';
      const data = Buffer.from('video data');
      store.put(key, data, { contentType: 'video/mp4', size: data.length });

      const meta = store.getMetadata(key);
      expect(meta).toBeTruthy();
      expect(meta.contentType).toBe('video/mp4');
      expect(meta.size).toBe(data.length);
    });
  });

  describe('delete', () => {
    it('should delete an existing file', () => {
      const key = 'media/file/delete-me.png';
      store.put(key, Buffer.from('data'), { contentType: 'image/png' });
      expect(store.has(key).exists).toBe(true);

      store.delete(key);
      expect(store.has(key).exists).toBe(false);
    });

    it('should not throw when deleting non-existent key', () => {
      expect(() => store.delete('media/file/nope.png')).not.toThrow();
    });
  });

  describe('chunked storage', () => {
    it('should store and detect individual chunks', () => {
      const key = 'media/file/big.mp4';
      store.putChunk(key, 0, Buffer.from('chunk0'), {});
      store.putChunk(key, 1, Buffer.from('chunk1'), {});

      expect(store.hasChunk(key, 0)).toBe(true);
      expect(store.hasChunk(key, 1)).toBe(true);
      expect(store.hasChunk(key, 2)).toBe(false);
    });

    it('should report missing chunks', () => {
      const key = 'media/file/big.mp4';
      store.putChunk(key, 0, Buffer.from('chunk0'), { numChunks: 3 });
      store.putChunk(key, 2, Buffer.from('chunk2'), {});

      const missing = store.missingChunks(key);
      // Returns array of missing chunk indices
      expect(missing).toContain(1);
      expect(missing).not.toContain(0);
      expect(missing).not.toContain(2);
    });

    it('should mark chunked file as complete', () => {
      const key = 'media/file/big.mp4';
      store.putChunk(key, 0, Buffer.from('chunk0'), {});
      store.markComplete(key);

      // After marking complete, has() should return true for the whole file
      expect(store.has(key).exists).toBe(true);
    });
  });

  describe('list', () => {
    it('should list all stored files', () => {
      store.put('media/file/a.png', Buffer.from('a'), {});
      store.put('media/file/b.png', Buffer.from('b'), {});

      const files = store.list();
      const keys = files.map(f => f.key || f.path || f);
      expect(files.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('getSize', () => {
    it('should return total size of stored content', () => {
      store.put('media/file/a.png', Buffer.from('aaaa'), { size: 4 });
      store.put('media/file/b.png', Buffer.from('bb'), { size: 2 });

      const size = store.getSize();
      expect(size).toBeGreaterThanOrEqual(6);
    });
  });

  describe('write locks (concurrent write prevention)', () => {
    it('should allow first createTempWrite and block second for same chunk', async () => {
      const key = 'media/file/locked.mp4';

      const handle1 = store.createTempWrite(key, 0);
      expect(handle1).not.toBeNull();
      expect(store.isWriteLocked(key, 0)).toBe(true);

      // Second write to same chunk should be blocked
      const handle2 = store.createTempWrite(key, 0);
      expect(handle2).toBeNull();

      // Write data and commit to release the lock
      handle1.writeStream.write(Buffer.from('data'));
      await new Promise(r => handle1.writeStream.end(r));
      handle1.commit({ contentType: 'video/mp4', numChunks: 2, chunkSize: 1024 });
      expect(store.isWriteLocked(key, 0)).toBe(false);
    });

    it('should allow writes to different chunks concurrently', async () => {
      const key = 'media/file/multi.mp4';

      const handle0 = store.createTempWrite(key, 0);
      const handle1 = store.createTempWrite(key, 1);

      expect(handle0).not.toBeNull();
      expect(handle1).not.toBeNull();

      handle0.writeStream.write(Buffer.from('chunk0'));
      handle1.writeStream.write(Buffer.from('chunk1'));
      await Promise.all([
        new Promise(r => handle0.writeStream.end(r)),
        new Promise(r => handle1.writeStream.end(r)),
      ]);
      handle0.commit({ contentType: 'video/mp4', numChunks: 2, chunkSize: 1024 });
      handle1.commit({ contentType: 'video/mp4', numChunks: 2, chunkSize: 1024 });
    });

    it('should release lock on abort', () => {
      const key = 'media/file/aborted.mp4';

      const handle = store.createTempWrite(key, 0);
      expect(handle).not.toBeNull();
      expect(store.isWriteLocked(key, 0)).toBe(true);

      handle.abort();
      expect(store.isWriteLocked(key, 0)).toBe(false);

      // Should allow a new write after abort
      const handle2 = store.createTempWrite(key, 0);
      expect(handle2).not.toBeNull();
      handle2.abort();
    });

    it('should allow write to whole file (not chunked)', async () => {
      const key = 'media/file/whole.png';

      const handle = store.createTempWrite(key, null);
      expect(handle).not.toBeNull();

      // Second write to same whole file should be blocked
      const handle2 = store.createTempWrite(key, null);
      expect(handle2).toBeNull();

      handle.writeStream.write(Buffer.from('image data'));
      await new Promise(r => handle.writeStream.end(r));
      handle.commit({ contentType: 'image/png', size: 10 });
      expect(store.isWriteLocked(key, null)).toBe(false);
    });
  });

  describe('write lock', () => {
    const key = 'player/api/v2/media/file/1.png';
    const write = (handle, text) => new Promise((resolve) => { handle.writeStream.end(text, resolve); });

    it('is released when the file cannot be put in place', async () => {
      const handle = store.createTempWrite(key, null);
      await write(handle, 'x');
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('I/O error'); });
      expect(() => handle.commit({})).toThrow('I/O error');
      rename.mockRestore();
      expect(store.isWriteLocked(key)).toBe(false);

      const next = store.createTempWrite(key, null);
      await write(next, 'y');
      next.commit({});
      expect(fs.readFileSync(store.getPath(key), 'utf8')).toBe('y');
    });

    it('is not taken when the directory cannot be created', async () => {
      const mkdir = vi.spyOn(fs, 'mkdirSync').mockImplementation(() => { throw new Error('no space left on device'); });
      expect(() => store.createTempWrite(key, null)).toThrow('no space');
      mkdir.mockRestore();
      expect(store.isWriteLocked(key)).toBe(false);
      store.createTempWrite(key, null).abort();
    });

    it('belongs to one writer: a late abort does not disturb the next one', async () => {
      const first = store.createTempWrite(key, null);
      await write(first, 'x');
      first.abort();
      const next = store.createTempWrite(key, null);
      await write(next, 'y');
      first.abort();
      expect(store.isWriteLocked(key)).toBe(true);
      next.commit({});
      next.abort();
      expect(fs.readFileSync(store.getPath(key), 'utf8')).toBe('y');
    });
  });

  describe('damaged metadata', () => {
    const key = 'player/api/v2/media/file/9.mp4';
    const metaFile = () => path.join(tmpDir, key, 'meta.json');
    const chunk = async (index, text, meta) => {
      const handle = store.createTempWrite(key, index);
      await new Promise((resolve) => { handle.writeStream.end(text, resolve); });
      handle.commit({ numChunks: 3, md5: 'new', ...meta });
    };

    it.each(['', '{"numChunks":3,"si', '\0\0\0', 'null'])('%j counts as a missing file and can be replaced', async (content) => {
      for (const i of [0, 1, 2]) await chunk(i, 'old', { md5: 'old' });
      fs.writeFileSync(metaFile(), content);

      expect(store.has(key)).toEqual({ exists: false, chunked: false, metadata: null });
      expect(store.missingChunks(key)).toEqual([]);
      expect(store.unmarkComplete(key)).toBe(false);
      store.markComplete(key);
      expect(() => store.list()).not.toThrow();

      // The chunks left over are of an unknown version
      await chunk(1, 'new');
      expect(store.has(key)).toMatchObject({ exists: true, chunked: true, metadata: { md5: 'new' } });
      expect(store.missingChunks(key)).toEqual([0, 2]);
      await chunk(0, 'new');
      expect(store.missingChunks(key)).toEqual([2]);
    });

    it('never appears by itself: metadata is replaced in one step', async () => {
      await chunk(0, 'x');
      const seen = [];
      const rename = fs.renameSync;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        seen.push(JSON.parse(fs.readFileSync(metaFile(), 'utf8')).md5);
        rename(from, to);
      });
      const write = vi.spyOn(fs, 'writeFileSync');
      await chunk(1, 'x', { md5: 'newer' });
      store.markComplete(key);
      store.unmarkComplete(key);
      store.put('other', Buffer.from('x'), {});
      expect(seen.length).toBeGreaterThan(3);
      expect(write.mock.calls.map(([file]) => file).filter((file) => !file.endsWith('.tmp'))).toEqual([]);
    });

    it('a file and its metadata change together when the disk is full', async () => {
      const whole = 'player/api/v2/media/file/1.png';
      store.put(whole, Buffer.from('old'), { md5: 'old' });
      const handle = store.createTempWrite(whole, null);
      await new Promise((resolve) => { handle.writeStream.end('changed', resolve); });
      vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('no space left on device'); });
      expect(() => handle.commit({ md5: 'new', size: 7 })).toThrow('no space');
      vi.restoreAllMocks();
      expect(fs.readFileSync(store.getPath(whole), 'utf8')).toBe('old');
      expect(store.getMetadata(whole).md5).toBe('old');
    });
  });
});
