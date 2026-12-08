/**
 * Bounded In-Memory Read Cache with In-Flight Deduplication & Stale-While-Error Fallback
 *
 * - Enforces explicit fresh TTL and bounded stale fallback TTL (never serves stale forever).
 * - Enforces maximum entry count with LRU eviction.
 * - Deduplicates concurrent identical loads so parallel requests share a single Firestore read.
 */

export type CacheHitStatus = 'HIT' | 'STALE' | 'MISS';

export interface BoundedReadCacheOptions {
  name: string;
  ttlMs: number;
  staleWhileErrorTtlMs: number;
  maxEntries: number;
  now?: () => number;
}

interface CacheEntry<T> {
  value: T;
  createdAt: number;
  freshUntil: number;
  staleUntil: number;
}

export interface CacheStats {
  name: string;
  size: number;
  maxEntries: number;
  hits: number;
  staleHits: number;
  misses: number;
  evictions: number;
}

export class BoundedReadCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly now: () => number;
  private hits = 0;
  private staleHits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(private readonly options: BoundedReadCacheOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  getFresh(key: string): T | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    const now = this.now();
    if (now > entry.freshUntil) {
      if (now > entry.staleUntil) {
        this.store.delete(key);
      }
      return null;
    }
    // Refresh LRU position
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  getStale(key: string): { value: T; ageMs: number } | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    const now = this.now();
    if (now > entry.staleUntil) {
      this.store.delete(key);
      return null;
    }
    this.staleHits += 1;
    return { value: entry.value, ageMs: Math.max(0, now - entry.createdAt) };
  }

  set(key: string, value: T): void {
    const now = this.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.options.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
        this.evictions += 1;
      }
    }
    this.store.set(key, {
      value,
      createdAt: now,
      freshUntil: now + this.options.ttlMs,
      staleUntil: now + this.options.staleWhileErrorTtlMs,
    });
  }

  async loadDeduped(key: string, loader: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    this.misses += 1;
    const promise = loader().then((value) => {
      this.set(key, value);
      return value;
    });

    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    }
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
    this.inFlight.clear();
    this.hits = 0;
    this.staleHits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  stats(): CacheStats {
    return {
      name: this.options.name,
      size: this.store.size,
      maxEntries: this.options.maxEntries,
      hits: this.hits,
      staleHits: this.staleHits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}
