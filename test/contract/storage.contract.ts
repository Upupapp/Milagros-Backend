/**
 * Storage contract suite (Sprint 28 plug-in checklist). Every StorageProvider (memory and local disk now, Cloud
 * Storage later) must pass it. Call `storageContract(name, open)` from an adapter's test file.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { StorageProvider } from '../../src/ports/storage.ts';

export function storageContract(name: string, open: () => Promise<{ storage: StorageProvider; close?: () => Promise<void> }>) {
  describe(`storage contract: ${name}`, () => {
    const key = '2026/10/0b5c3c4e-1d2a-4c1e-9f00-123456789abc.pdf';
    it('puts, gets byte-for-byte, lists and deletes', async () => {
      const { storage, close } = await open();
      try {
        const data = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0x10]);
        await storage.put(key, data);
        assert.deepEqual(await storage.get(key), data);
        const listed = await storage.list();
        const o = listed.find((x) => x.key === key);
        assert.ok(o, 'listed');
        assert.equal(o.size, data.length);
        assert.ok(o.modifiedAt instanceof Date);
        await storage.put(key, Buffer.from('v2'));
        assert.equal((await storage.get(key))!.toString(), 'v2', 'put overwrites');
        await storage.delete(key);
        assert.equal(await storage.get(key), null);
        await storage.delete(key); // idempotent
      } finally {
        await close?.();
      }
    });
    it('rejects keys the server would never generate (no path traversal)', async () => {
      const { storage, close } = await open();
      try {
        for (const bad of ['../etc/passwd', '2026/10/../../x.pdf', '/abs/path.pdf', 'plain.pdf'])
          await assert.rejects(storage.put(bad, Buffer.from('x')), bad);
      } finally {
        await close?.();
      }
    });
  });
}
