export const terrainCacheDefaultsMiB = { raw: 128, prepared: 256 } as const;

/** 按实际缓冲区大小淘汰最久未用的条目；空区域也计费，避免键无限增长。 */
export class ByteCache<T> {
  private entries = new Map<string, { value: T; cost: number }>();
  private bytes = 0;
  private budget: number;
  private readonly onEvict?: (key: string) => void;
  constructor(budget: number, onEvict?: (key: string) => void) {
    this.budget = 0;
    this.resize(budget);
    this.onEvict = onEvict;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, size: number) {
    const previous = this.entries.get(key);
    if (previous) {
      this.bytes -= previous.cost;
      this.entries.delete(key);
    }
    const cost = size + 512;
    if (cost > this.budget) {
      this.onEvict?.(key);
      return;
    }
    this.entries.set(key, { value, cost });
    this.bytes += cost;
    this.trim();
  }

  get enabled() { return this.budget > 0; }

  resize(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw RangeError("缓存预算须为非负整数字节");
    if (bytes === this.budget) return;
    this.budget = bytes;
    this.trim();
  }

  private trim() {
    if (this.bytes <= this.budget) return;
    for (const [oldest, entry] of this.entries) {
      if (this.bytes <= this.budget) break;
      this.entries.delete(oldest);
      this.bytes -= entry.cost;
      this.onEvict?.(oldest);
    }
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }
}
