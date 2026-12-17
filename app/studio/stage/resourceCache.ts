// Only immutable assets belong here. Keep the active item pinned, even if
// a single texture exceeds the budget. Ownership changes in the load queue.
export class ResourceCache<T> {
  private entries = new Map<string, { value: T; bytes: number }>()
  bytes = 0
  hits = 0
  misses = 0
  constructor(private limit: number, private maxBytes: number, private release?: (key: string) => Promise<void>) {}

  async get(key: string, load: () => Promise<T>, size: (value: T) => number, pinned?: string) {
    const old = this.entries.get(key)
    if (old) {
      this.hits++
      this.entries.delete(key)
      this.entries.set(key, old)
      return old.value
    }
    this.misses++
    const value = await load()
    // Body and expression may resolve to the same URL in one Promise.all.
    const concurrent = this.entries.get(key)
    if (concurrent) return concurrent.value
    const bytes = size(value)
    if (this.release || bytes <= this.maxBytes) {
      this.entries.set(key, { value, bytes })
      this.bytes += bytes
      await this.trim(key, pinned)
    }
    return value
  }

  async trim(active?: string, pinned?: string) {
    for (const [key, item] of this.entries) {
      if (this.entries.size <= this.limit && this.bytes <= this.maxBytes) break
      if (key === active || key === pinned) continue
      this.entries.delete(key)
      this.bytes -= item.bytes
      if (this.release) await this.release(key)
    }
  }

  async clear() {
    const keys = [...this.entries.keys()]
    this.entries.clear()
    this.bytes = 0
    this.hits = this.misses = 0
    if (this.release) await Promise.all(keys.map(this.release))
  }
}
