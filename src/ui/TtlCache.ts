/** Small time-limited cache (remote folder listings). */
export class TtlCache<V> {
  private readonly map = new Map<string, { at: number; value: V }>();

  constructor(private readonly ttlMs = 30000, private readonly now: () => number = () => Date.now()) {}

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (this.now() - hit.at >= this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: V): void {
    this.map.set(key, { at: this.now(), value });
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  /** Drops every key that starts with prefix. */
  deletePrefix(prefix: string): void {
    for (const k of [...this.map.keys()]) if (k.startsWith(prefix)) this.map.delete(k);
  }

  clear(): void {
    this.map.clear();
  }
}
