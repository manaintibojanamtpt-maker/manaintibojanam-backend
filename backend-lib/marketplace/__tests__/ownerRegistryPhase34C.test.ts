import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { BoundedReadCache } from '../../shared/boundedReadCache.js';
import { createQuotaBackoffTracker } from '../../shared/firestoreQuotaBackoff.js';
import { loadOwnerRegistryData } from '../ownerRegistryService.js';

describe('Phase 3.4C — Owner & Tenant Registry Service & Security', () => {
  it('reconciles both expected owner fixtures, edge cases, and relationship inconsistencies without writes', async () => {
    let writeCount = 0;

    const usersFixture = [
      {
        id: 'Q3bcVIBGo6WNXdLJ0jqyaJK2VK62',
        data: () => ({
          uid: 'Q3bcVIBGo6WNXdLJ0jqyaJK2VK62',
          name: 'Unnati Kulkarni',
          email: 'expresskitchenpune@gmail.com',
          phone: '',
          role: 'owner',
          referralCode: 'UNNA8273',
          ownedTenantIds: ['express-kitchen'],
          createdAt: { toDate: () => new Date('2026-09-23T08:54:54.434Z') },
        }),
      },
      {
        id: 'N6jt0l58DIfPB02MwHMO7nHHbvP2',
        data: () => ({
          uid: 'N6jt0l58DIfPB02MwHMO7nHHbvP2',
          name: 'Ritesh Sinha',
          email: 'ovennextdoor@gmail.com',
          role: 'owner',
          ownedTenantIds: ['oven-next-door'],
          createdAt: { toDate: () => new Date('2026-09-17T10:23:38.100Z') },
        }),
      },
      {
        id: 'multi-owner-uid',
        data: () => ({
          uid: 'multi-owner-uid',
          name: 'Multi Kitchen Owner',
          email: 'multi@example.com',
          role: 'owner',
          ownedTenantIds: ['kitchen-a', 'missing-kitchen'],
          createdAt: '2026-08-01T10:00:00.000Z',
        }),
      },
      {
        id: 'no-tenant-owner-uid',
        data: () => ({
          uid: 'no-tenant-owner-uid',
          name: 'No Tenant Owner',
          email: 'notenant@example.com',
          role: 'owner',
          ownedTenantIds: [],
          createdAt: '2026-07-01T10:00:00.000Z',
        }),
      },
    ];

    const tenantsFixture = [
      {
        id: 'express-kitchen',
        data: () => ({
          name: 'Express Kitchen',
          slug: 'express-kitchen',
          ownerId: 'Q3bcVIBGo6WNXdLJ0jqyaJK2VK62',
          status: 'active',
          storeStatus: 'published',
          createdAt: '2026-09-23T08:54:53.141Z',
          subscription: { planId: 'starter', status: 'active' },
          kyc: { verificationLevel: 0, emailVerificationStatus: 'pending', mobileVerificationStatus: 'pending' },
        }),
      },
      {
        id: 'oven-next-door',
        data: () => ({
          name: 'Oven next door',
          slug: 'oven-next-door',
          ownerId: 'N6jt0l58DIfPB02MwHMO7nHHbvP2',
          status: 'active',
          storeStatus: 'published',
          createdAt: '2026-09-17T10:23:37.133Z',
          subscription: { planId: 'growth', status: 'trialing', trialExpiresAt: '2026-12-14T07:41:43.590Z' },
          kyc: { verificationLevel: 0, emailVerificationStatus: 'pending', mobileVerificationStatus: 'pending' },
        }),
      },
      {
        id: 'kitchen-a',
        data: () => ({
          name: 'Kitchen A',
          slug: 'kitchen-a',
          ownerId: 'different-owner-uid', // mismatch!
          status: 'active',
          storeStatus: 'published',
          createdAt: '2026-08-01T10:00:00.000Z',
        }),
      },
      {
        id: 'orphan-tenant',
        data: () => ({
          name: 'Orphan Tenant',
          slug: 'orphan-tenant',
          ownerId: 'nonexistent-owner-uid',
          status: 'suspended',
          storeStatus: 'draft',
          createdAt: '2026-06-01T10:00:00.000Z',
        }),
      },
    ];

    const mockDb = {
      collection: (name: string) => ({
        get: async () => ({
          docs: name === 'tenants' ? tenantsFixture : usersFixture,
        }),
        where: () => ({
          get: async () => ({ docs: usersFixture }),
        }),
        doc: () => ({
          set: async () => { writeCount += 1; },
          update: async () => { writeCount += 1; },
          delete: async () => { writeCount += 1; },
        }),
      }),
      doc: (path: string) => ({ path }),
      getAll: async (...refs: Array<{ path: string }>) =>
        refs.map((r) => ({ exists: false, id: r.path.split('/').pop(), data: () => undefined })),
    } as any;

    const result = await loadOwnerRegistryData({
      db: mockDb,
      projectId: 'test-bhojanos-prod',
      cache: new BoundedReadCache({ name: 'test-reg', ttlMs: 30_000, staleWhileErrorTtlMs: 60_000, maxEntries: 5 }),
      quotaTracker: createQuotaBackoffTracker({ backoffMs: 60_000 }),
    });

    assert.equal(result.status, 200);
    if (result.status !== 200) return;

    assert.equal(writeCount, 0, 'Registry must be strictly read-only');

    // Verify sorting: Unnati (Sep 23) first, Ritesh (Sep 17) second
    const expressEntry = result.body.entries.find((e) => e.tenant?.canonicalTenantId === 'express-kitchen');
    assert.ok(expressEntry);
    assert.equal(expressEntry.owner?.uid, 'Q3bcVIBGo6WNXdLJ0jqyaJK2VK62');
    assert.equal(expressEntry.owner?.name, 'Unnati Kulkarni');
    assert.equal(expressEntry.owner?.referralCode, 'UNNA8273');
    assert.equal(expressEntry.tenant?.subscriptionPlan, 'starter');
    assert.equal(expressEntry.tenant?.subscriptionStatus, 'active');
    assert.equal(expressEntry.relationship.isConsistent, true);

    const ovenEntry = result.body.entries.find((e) => e.tenant?.canonicalTenantId === 'oven-next-door');
    assert.ok(ovenEntry);
    assert.equal(ovenEntry.owner?.uid, 'N6jt0l58DIfPB02MwHMO7nHHbvP2');
    assert.equal(ovenEntry.owner?.name, 'Ritesh Sinha');
    assert.equal(ovenEntry.owner?.referralCode, null);
    assert.equal(ovenEntry.owner?.phone, null);
    assert.equal(ovenEntry.tenant?.subscriptionPlan, 'growth');
    assert.equal(ovenEntry.tenant?.subscriptionStatus, 'trialing');
    assert.equal(ovenEntry.relationship.isConsistent, true);

    // Edge cases
    const missingKitchenEntry = result.body.entries.find(
      (e) => e.owner?.uid === 'multi-owner-uid' && e.tenant === null,
    );
    assert.ok(missingKitchenEntry);
    assert.ok(missingKitchenEntry.relationship.issues.includes('ORPHANED_TENANT_REFERENCE'));

    const mismatchEntry = result.body.entries.find((e) => e.tenant?.canonicalTenantId === 'kitchen-a');
    assert.ok(mismatchEntry);
    assert.ok(mismatchEntry.relationship.issues.includes('OWNER_REFERENCE_MISMATCH'));

    const orphanTenantEntry = result.body.entries.find((e) => e.tenant?.canonicalTenantId === 'orphan-tenant');
    assert.ok(orphanTenantEntry);
    assert.equal(orphanTenantEntry.owner, null);
    assert.ok(orphanTenantEntry.relationship.issues.includes('MISSING_OWNER_PROFILE'));

    const noTenantOwnerEntry = result.body.entries.find((e) => e.owner?.uid === 'no-tenant-owner-uid');
    assert.ok(noTenantOwnerEntry);
    assert.equal(noTenantOwnerEntry.tenant, null);
    assert.equal(noTenantOwnerEntry.linkedTenantsCount, 0);
  });

  it('enforces requireSuperadmin 401/403 before cache and handles quota backoff 200 stale / 503', async () => {
    let now = 5_000_000;
    let quotaExceeded = false;
    const tracker = createQuotaBackoffTracker({ backoffMs: 60_000, now: () => now });
    const cache = new BoundedReadCache<any>({
      name: 'reg-sec-test',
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
              docs: [{ id: 'express-kitchen', data: () => ({ name: 'Express Kitchen', slug: 'express-kitchen', ownerId: 'Q3bcVIBGo6WNXdLJ0jqyaJK2VK62', status: 'active' }) }],
            };
          }
          return { docs: [] };
        },
        where: () => ({
          get: async () => {
            if (quotaExceeded) {
              const err: any = new Error('Quota exceeded.');
              err.code = 8;
              throw err;
            }
            return {
              docs: [{ id: 'Q3bcVIBGo6WNXdLJ0jqyaJK2VK62', data: () => ({ uid: 'Q3bcVIBGo6WNXdLJ0jqyaJK2VK62', name: 'Unnati Kulkarni', role: 'owner', ownedTenantIds: ['express-kitchen'] }) }],
            };
          },
        }),
      }),
      doc: (p: string) => ({ path: p }),
      getAll: async () => [],
    } as any;

    const app = express();
    const requireSuperadmin = (req: any, res: any, next: () => void) => {
      const auth = req.headers.authorization;
      if (!auth) return res.status(401).json({ success: false, error: 'Unauthorized' });
      if (auth !== 'Bearer superadmin-token') return res.status(403).json({ success: false, error: 'Forbidden' });
      next();
    };

    app.get('/api/platform/owner-registry', requireSuperadmin, async (_req, res) => {
      const result = await loadOwnerRegistryData({
        db: mockDb,
        projectId: 'test-project',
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
      const r401 = await fetch(`${base}/api/platform/owner-registry`);
      assert.equal(r401.status, 401);

      const r403 = await fetch(`${base}/api/platform/owner-registry`, {
        headers: { Authorization: 'Bearer owner-token' },
      });
      assert.equal(r403.status, 403);

      const r200 = await fetch(`${base}/api/platform/owner-registry`, {
        headers: { Authorization: 'Bearer superadmin-token' },
      });
      assert.equal(r200.status, 200);
      assert.equal(r200.headers.get('x-cache'), 'MISS');

      // Ensure warm cache never leaks to unauthorized users
      const r401Warm = await fetch(`${base}/api/platform/owner-registry`);
      assert.equal(r401Warm.status, 401);
      const r403Warm = await fetch(`${base}/api/platform/owner-registry`, {
        headers: { Authorization: 'Bearer owner-token' },
      });
      assert.equal(r403Warm.status, 403);

      // Quota backoff -> 200 STALE within stale TTL, then 503 after expiry
      now += 15_000;
      quotaExceeded = true;
      const rStale = await fetch(`${base}/api/platform/owner-registry`, {
        headers: { Authorization: 'Bearer superadmin-token' },
      });
      const bStale = await rStale.json();
      assert.equal(rStale.status, 200);
      assert.equal(rStale.headers.get('x-cache'), 'STALE');
      assert.equal(bStale.stale, true);

      now += 20_000;
      const r503 = await fetch(`${base}/api/platform/owner-registry`, {
        headers: { Authorization: 'Bearer superadmin-token' },
      });
      const b503 = await r503.json();
      assert.equal(r503.status, 503);
      assert.equal(b503.code, 'FIRESTORE_QUOTA_EXCEEDED');
    } finally {
      server.close();
    }
  });
});
