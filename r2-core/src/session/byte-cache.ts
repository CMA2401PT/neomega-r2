/** 按实际缓冲区大小淘汰最久未用的条目；空区域也计费，避免键无限增长。 */
export class ByteCache<T> {
  private entries = new Map<string, { value: T; cost: number }>();
  private bytes = 0;
  private readonly budget: number;
  private readonly onEvict?: (key: string) => void;
  constructor(budget: number, onEvict?: (key: string) => void) {
    this.budget = budget;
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
    for (const [oldest, entry] of this.entries) {
      if (this.bytes + cost <= this.budget) break;
      this.entries.delete(oldest);
      this.bytes -= entry.cost;
      this.onEvict?.(oldest);
    }
    this.entries.set(key, { value, cost });
    this.bytes += cost;
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }
}
