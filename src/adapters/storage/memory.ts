import { assertKey, type StorageProvider, type StoredObject } from '../../ports/storage.ts';

export class MemoryStorage implements StorageProvider {
  readonly kind = 'memory' as const;
  private readonly objects = new Map<string, { data: Buffer; modifiedAt: Date }>();
  constructor(private readonly now: () => Date = () => new Date()) {}
  async put(key: string, data: Buffer) {
    assertKey(key);
    this.objects.set(key, { data: Buffer.from(data), modifiedAt: this.now() });
  }
  async get(key: string) {
    const o = this.objects.get(key);
    return o ? Buffer.from(o.data) : null;
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async list(): Promise<StoredObject[]> {
    return [...this.objects.entries()]
      .map(([key, o]) => ({ key, size: o.data.length, modifiedAt: o.modifiedAt }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }
}
