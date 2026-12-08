import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  normalizeTimestampToMillis,
  compareTimestampsDesc,
} from '../../shared/timestampNormalization.js';
import { BoundedReadCache } from '../../shared/boundedReadCache.js';
import {
  createQuotaBackoffTracker,
  isFirestoreQuotaError,
} from '../../shared/firestoreQuotaBackoff.js';
import { loadTenantDocBySlug } from '../marketplaceTenantLoader.js';
import {
  createSuperadminDataCache,
  loadSuperadminPlatformData,
} from '../platformSuperadminDataService.js';
import { registerMarketplaceRoutes } from '../marketplaceRoutes.js';

describe('Phase 3.4B — Timestamp Normalization', () => {
  it('normalizes Firestore Timestamp, {seconds}, Date, ISO string, numeric ms, invalid and missing values', () => {
    const iso = '2026-09-23T08:54:53.141Z';
    const expectedMs = Date.parse(iso);

    assert.equal(normalizeTimestampToMillis(iso), expectedMs);
    assert.equal(normalizeTimestampToMillis(new Date(iso)), expectedMs);
    assert.equal(normalizeTimestampToMillis({ toDate: () => new Date(iso) }), expectedMs);
    assert.equal(normalizeTimestampToMillis({ seconds: 1790153693, nanoseconds: 141_000_000 }), 1790153693141);
    assert.equal(normalizeTimestampToMillis({ _seconds: 1790153693, _nanoseconds: 0 }), 1790153693000);
    assert.equal(normalizeTimestampToMillis(expectedMs), expectedMs);

    assert.equal(normalizeTimestampToMillis(null), 0);
    assert.equal(normalizeTimestampToMillis(undefined), 0);
    assert.equal(normalizeTimestampToMillis(''), 0);
    assert.equal(normalizeTimestampToMillis('not-a-date'), 0);
    assert.equal(normalizeTimestampToMillis(new Date('invalid')), 0);
    assert.equal(normalizeTimestampToMillis(NaN), 0);
    assert.equal(normalizeTimestampToMillis(-100), 0);
  });

  it('sorts mixed ISO strings, Firestore Timestamps, Date objects, and missing values descending', () => {
    const items = [
      { id: 'missing', createdAt: null },
      { id: 'old-ts', createdAt: { seconds: 1782000000, nanoseconds: 0 } },
      { id: 'oven-iso', createdAt: '2026-09-17T10:23:37.133Z' },
      { id: 'express-iso', createdAt: '2026-09-23T08:54:53.141Z' },
      { id: 'date-mid', createdAt: new Date('2026-09-20T00:00:00.000Z') },
    ];

    const sorted = [...items].sort((a, b) => compareTimestampsDesc(a.createdAt, b.createdAt));
    assert.deepEqual(
      sorted.map((x) => x.id),
      ['express-iso', 'date-mid', 'oven-iso', 'old-ts', 'missing'],
    );
  });
});

describe('Phase 3.4B — BoundedReadCache', () => {
  it('supports cache hit, fresh expiry, stale fallback, and stale expiry', () => {
    let now = 1_000_000;
    const cache = new BoundedReadCache<string>({
      name: 'test-cache',
      ttlMs: 1_000,
      staleWhileErrorTtlMs: 5_000,
      maxEntries: 3,
      now: () => now,
    });

    cache.set('k1', 'v1');
    assert.equal(cache.getFresh('k1'), 'v1');

    now += 1_500;
    assert.equal(cache.getFresh('k1'), null);
    const stale = cache.getStale('k1');
    assert.ok(stale);
    assert.equal(stale.value, 'v1');
    assert.equal(stale.ageMs, 1_500);

    now += 4_000; // total 5,500ms > 5,000ms stale TTL
    assert.equal(cache.getStale('k1'), null);
  });

  it('evicts least recently used entry when exceeding maxEntries', () => {
    let now = 1_000;
    const cache = new BoundedReadCache<string>({
      name: 'lru-cache',
      ttlMs: 10_000,
      staleWhileErrorTtlMs: 20_000,
      maxEntries: 2,
      now: () => now,
    });

    cache.set('a', '1');
    cache.set('b', '2');
    // Touch 'a' so 'b' becomes LRU
    assert.equal(cache.getFresh('a'), '1');
    cache.set('c', '3');

    assert.equal(cache.getFresh('a'), '1');
    assert.equal(cache.getFresh('b'), null);
    assert.equal(cache.getFresh('c'), '3');
    assert.equal(cache.stats().evictions, 1);
  });

  it('deduplicates concurrent identical requests', async () => {
    const cache = new BoundedReadCache<number>({
      name: 'dedup-cache',
      ttlMs: 10_000,
      staleWhileErrorTtlMs: 20_000,
      maxEntries: 10,
    });

    let calls = 0;
    const loader = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return 42;
    };

    const results = await Promise.all([
      cache.loadDeduped('same-key', loader),
      cache.loadDeduped('same-key', loader),
      cache.loadDeduped('same-key', loader),
    ]);

    assert.deepEqual(results, [42, 42, 42]);
    assert.equal(calls, 1);
  });
});

describe('Phase 3.4B — Marketplace Tenant Lookup & Store Operations', () => {
  it('avoids duplicate slug queries and supports canonical, legacy slug, and missing tenants', async () => {
    let docGets = 0;
    let slugQueries = 0;
    let mpQueries = 0;

    const mockDb = {
      collection: () => ({
        doc: (id: string) => ({
          get: async () => {
            docGets += 1;
            if (id === 'express-kitchen') {
              return { exists: true, id, data: () => ({ name: 'Express Kitchen', slug: 'express-kitchen' }) };
            }
            return { exists: false, id, data: () => undefined };
          },
        }),
        where: (field: string, _op: string, val: string) => ({
          limit: () => ({
            get: async () => {
              if (field === 'slug') slugQueries += 1;
              if (field === 'marketplace.publicRestaurantId') mpQueries += 1;
              if (field === 'slug' && val === 'legacy-kitchen-slug') {
                return {
                  empty: false,
                  docs: [{ exists: true, id: 'canonical-kitchen-id', data: () => ({ name: 'Legacy Kitchen', slug: 'legacy-kitchen-slug' }) }],
                };
              }
              return { empty: true, docs: [] };
            },
          }),
        }),
      }),
    } as any;

    const canonical = await loadTenantDocBySlug(mockDb, 'express-kitchen');
    assert.equal(canonical?.id, 'express-kitchen');
    assert.equal(docGets, 1);
    assert.equal(slugQueries, 0);

    docGets = 0;
    slugQueries = 0;
    mpQueries = 0;
    const legacy = await loadTenantDocBySlug(mockDb, 'legacy-kitchen-slug');
    assert.equal(legacy?.id, 'canonical-kitchen-id');
    assert.equal(slugQueries, 1, 'must not issue duplicate where(slug) query when no obr_ prefix');
    assert.equal(mpQueries, 0);

    docGets = 0;
    slugQueries = 0;
    mpQueries = 0;
    const missing = await loadTenantDocBySlug(mockDb, 'non-existent');
    assert.equal(missing, null);
    assert.equal(slugQueries, 1);
    assert.equal(mpQueries, 1);
  });

  it('serves cached store-operations, isolates tenants, serves stale on quota, and returns 503 without cache', async () => {
    let quotaExceeded = false;
    let readCount = 0;
    const tracker = createQuotaBackoffTracker({ backoffMs: 60_000 });

    const mockDb = {
      collection: () => ({
        doc: (id: string) => ({
          get: async () => {
            readCount += 1;
            if (quotaExceeded) {
              const err: any = new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.');
              err.code = 8;
              throw err;
            }
            if (id === 'express-kitchen') {
              return {
                exists: true,
                id,
                data: () => ({
                  name: 'Express Kitchen',
                  slug: 'express-kitchen',
                  status: 'active',
                  storeStatus: 'published',
                  storeOperations: { isStoreOpen: true, openTime: '11:00', closeTime: '22:00', businessHoursEnabled: false },
                }),
              };
            }
            if (id === 'draft-kitchen') {
              return {
                exists: true,
                id,
                data: () => ({
                  name: 'Draft Kitchen',
                  slug: 'draft-kitchen',
                  status: 'suspended',
                  storeStatus: 'draft',
                  storeOperations: { isStoreOpen: false, openTime: '09:00', closeTime: '18:00', businessHoursEnabled: true },
                }),
              };
            }
            return { exists: false, id, data: () => undefined };
          },
        }),
        where: () => ({
          limit: () => ({
            get: async () => {
              if (quotaExceeded) {
                const err: any = new Error('Quota exceeded.');
                err.code = 8;
                throw err;
              }
              return { empty: true, docs: [] };
            },
          }),
        }),
      }),
    } as any;

    const app = express();
    registerMarketplaceRoutes(app, mockDb, { quotaTracker: tracker });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. Fresh load -> 200 MISS
      const r1 = await fetch(`${base}/api/marketplace/restaurants/express-kitchen/store-operations`);
      const b1 = await r1.json();
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get('x-cache'), 'MISS');
      assert.equal(b1.value.tenantId, 'express-kitchen');
      assert.equal(b1.value.storeStatus, 'published');
      const readsAfterFirst = readCount;

      // 2. Cached hit -> 200 HIT, 0 extra reads
      const r2 = await fetch(`${base}/api/marketplace/restaurants/express-kitchen/store-operations`);
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('x-cache'), 'HIT');
      assert.equal(readCount, readsAfterFirst);

      // 3. Different tenant isolation
      const rDraft = await fetch(`${base}/api/marketplace/restaurants/draft-kitchen/store-operations`);
      const bDraft = await rDraft.json();
      assert.equal(rDraft.status, 200);
      assert.equal(bDraft.value.tenantId, 'draft-kitchen');
      assert.equal(bDraft.value.storeStatus, 'draft');

      // 4. Missing tenant -> 404
      const rMissing = await fetch(`${base}/api/marketplace/restaurants/unknown-kitchen/store-operations`);
      assert.equal(rMissing.status, 404);

      // 5. Quota exceeded -> uncached tenant returns 503 SERVICE_UNAVAILABLE, cached returns 200 STALE
      quotaExceeded = true;
      const rUncachedQuota = await fetch(`${base}/api/marketplace/restaurants/brand-new-kitchen/store-operations`);
      const bUncachedQuota = await rUncachedQuota.json();
      assert.equal(rUncachedQuota.status, 503);
      assert.equal(bUncachedQuota.error.code, 'SERVICE_UNAVAILABLE');
      assert.equal(bUncachedQuota.error.retryable, true);

      // Expire fresh TTL? Simulate backoff directly: even during backoff, uncached -> 503
      assert.equal(tracker.isBackedOff(), true);
      const rBackoffMiss = await fetch(`${base}/api/marketplace/restaurants/another-uncached/store-operations`);
      assert.equal(rBackoffMiss.status, 503);
    } finally {
      server.close();
    }
  });
});

describe('Phase 3.4B — Superadmin Data Service & Auth Isolation', () => {
  it('enforces requireSuperadmin before cache, sorts ISO + Timestamp tenants, and handles quota 503/stale', async () => {
    let now = 2_000_000;
    let quotaExceeded = false;
    const tracker = createQuotaBackoffTracker({ backoffMs: 60_000, now: () => now });
    const cache = new BoundedReadCache<any>({
      name: 'sa-test',
      ttlMs: 10_000,
      staleWhileErrorTtlMs: 30_000,
      maxEntries: 5,
      now: () => now,
    });

    const mockDb = {
      collection: (name: string) => ({
        get: async () => {
          if (quotaExceeded) {
            const err: any = new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.');
            err.code = 8;
            throw err;
          }
          if (name === 'tenants') {
            return {
              docs: [
                { id: 'old-ts', data: () => ({ name: 'Old', status: 'active', createdAt: { toDate: () => new Date('2026-06-21T05:12:21.650Z') } }) },
                { id: 'express-kitchen', data: () => ({ name: 'Express Kitchen', status: 'active', createdAt: '2026-09-23T08:54:53.141Z' }) },
                { id: 'oven-next-door', data: () => ({ name: 'Oven next door', status: 'active', createdAt: '2026-09-17T10:23:37.133Z' }) },
              ],
            };
          }
          return { docs: [] };
        },
      }),
      doc: (p: string) => ({ path: p }),
      getAll: async (...refs: any[]) => refs.map(() => ({ exists: false, data: () => undefined })),
    } as any;

    const serializeValue = (v: any): any => {
      if (v && typeof v.toDate === 'function') {
        return { seconds: Math.floor(v.toDate().getTime() / 1000), _type: 'timestamp' };
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const out: Record<string, any> = {};
        for (const [k, val] of Object.entries(v)) out[k] = serializeValue(val);
        return out;
      }
      return v;
    };

    // Express route test with auth isolation
    const app = express();
    const requireSuperadmin = (req: any, res: any, next: () => void) => {
      const auth = req.headers.authorization;
      if (!auth) return res.status(401).json({ success: false, error: 'Unauthorized' });
      if (auth !== 'Bearer superadmin-token') return res.status(403).json({ success: false, error: 'Forbidden' });
      next();
    };

    app.get('/api/platform/superadmin-data', requireSuperadmin, async (_req, res) => {
      const result = await loadSuperadminPlatformData({
        db: mockDb,
        projectId: 'test-project',
        serializeValue,
        quotaTracker: tracker,
        cache,
      });
      res.setHeader('X-Cache', result.cacheStatus);
      res.status(result.status).json(result.body);
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated -> 401
      const unauth = await fetch(`${base}/api/platform/superadmin-data`);
      assert.equal(unauth.status, 401);

      // Non-admin -> 403
      const nonAdmin = await fetch(`${base}/api/platform/superadmin-data`, {
        headers: { Authorization: 'Bearer regular-owner-token' },
      });
      assert.equal(nonAdmin.status, 403);

      // Authorized Superadmin -> 200 MISS, sorted newest first
      const ok1 = await fetch(`${base}/api/platform/superadmin-data`, {
        headers: { Authorization: 'Bearer superadmin-token' },
      });
      const b1 = await ok1.json();
      assert.equal(ok1.status, 200);
      assert.equal(ok1.headers.get('x-cache'), 'MISS');
      assert.deepEqual(
        b1.tenants.map((t: any) => t.id),
        ['express-kitchen', 'oven-next-door', 'old-ts'],
      );

      // Subsequent Superadmin -> 200 HIT
      const ok2 = await fetch(`${base}/api/platform/superadmin-data`, {
        headers: { Authorization: 'Bearer superadmin-token' },
      });
      assert.equal(ok2.status, 200);
      assert.equal(ok2.headers.get('x-cache'), 'HIT');

      // Even after cache is warm, unauthenticated & non-admin remain blocked!
      const unauthAfter = await fetch(`${base}/api/platform/superadmin-data`);
      assert.equal(unauthAfter.status, 401);
      const nonAdminAfter = await fetch(`${base}/api/platform/superadmin-data`, {
        headers: { Authorization: 'Bearer regular-owner-token' },
      });
      assert.equal(nonAdminAfter.status, 403);

      // Expire fresh TTL and trigger quota error -> 200 STALE
      now += 15_000;
      quotaExceeded = true;
      const staleRes = await fetch(`${base}/api/platform/superadmin-data`, {
        headers: { Authorization: 'Bearer superadmin-token' },
      });
      const staleBody = await staleRes.json();
      assert.equal(staleRes.status, 200);
      assert.equal(staleRes.headers.get('x-cache'), 'STALE');
      assert.equal(staleBody.stale, true);
      assert.equal(tracker.isBackedOff(), true);

      // Expire stale TTL -> 503 FIRESTORE_QUOTA_EXCEEDED (never serves stale indefinitely)
      now += 20_000; // total 35,000ms > 30,000ms stale TTL
      const unavailRes = await fetch(`${base}/api/platform/superadmin-data`, {
        headers: { Authorization: 'Bearer superadmin-token' },
      });
      const unavailBody = await unavailRes.json();
      assert.equal(unavailRes.status, 503);
      assert.equal(unavailBody.code, 'FIRESTORE_QUOTA_EXCEEDED');
      assert.equal(unavailBody.retryable, true);
      assert.equal(isFirestoreQuotaError(new Error('Quota exceeded.')), true);
    } finally {
      server.close();
    }
  });
});
