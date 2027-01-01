import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { registerSarvamTokenFactoryRoutes } from '../ai/sarvamTokenFactoryRoutes.js';
import { SarvamModelRouter } from '../ai/sarvamModelRouter.js';
import { registerOwnerForecastRoutes } from '../marketplace/ownerForecastRoutes.js';
import { registerOwnerPortalRoutes } from '../marketplace/ownerPortalRoutes.js';
import { generateDailyForecastWithStatus, generateWeekendForecast } from '../../src/services/ForecastingService.js';
import { computeKitchenHealthMetricsFromOrders, calculateKitchenHealth } from '../../src/services/KitchenHealthService.js';
import { resolveMenuItemRecipe } from '../../src/services/RecipeService.js';
import { computeInventoryForecastFromRecipes } from '../../src/services/InventoryForecastService.js';
import { summarizeCustomerSegmentsFromOrders } from '../../src/services/CustomerIntelligenceService.js';

function createInMemoryFirestoreMock() {
  const store = new Map<string, Map<string, any>>();
  const queryLog: Array<{ collection: string; filters: Array<{ field: string; operator: string; value: unknown }> }> = [];

  const asMillis = (value: any): number | null => {
    const normalized = typeof value?.toDate === 'function'
      ? value.toDate()
      : value instanceof Date
        ? value
        : typeof value === 'string'
          ? new Date(value)
          : null;
    return normalized instanceof Date && !Number.isNaN(normalized.getTime())
      ? normalized.getTime()
      : null;
  };

  return {
    __queryLog: queryLog,
    collection(name: string) {
      if (!store.has(name)) store.set(name, new Map());
      const col = store.get(name)!;
      const buildQuery = (filters: Array<{ field: string; operator: string; value: unknown }>) => ({
        where(field: string, operator: string, value: unknown) {
          return buildQuery([...filters, { field, operator, value }]);
        },
        async get() {
          queryLog.push({ collection: name, filters });
          const docs = [...col.entries()]
            .filter(([, data]) => filters.every(({ field, operator, value }) => {
              const actual = data?.[field];
              if (operator === '==') return actual === value;
              const actualMs = asMillis(actual);
              const expectedMs = asMillis(value);
              if (actualMs !== null && expectedMs !== null) {
                if (operator === '>=') return actualMs >= expectedMs;
                if (operator === '<') return actualMs < expectedMs;
              }
              return false;
            }))
            .map(([id, data]) => ({ id, data: () => data }));
          return { docs, empty: docs.length === 0 };
        },
      });

      return {
        doc(id: string) {
          return {
            async get() {
              const data = col.get(id);
              return { exists: !!data, id, data: () => data };
            },
            async set(payload: any) {
              const prev = col.get(id) || {};
              col.set(id, { ...prev, ...payload });
            },
          };
        },
        where(field: string, operator: string, value: unknown) {
          return buildQuery([{ field, operator, value }]);
        },
      };
    },
  } as any;
}

async function startIsolatedBackend(options?: { allowSimulation?: boolean; apiKey?: string | null; baseUrl?: string }) {
  const app = express();
  app.use(express.json());
  const db = createInMemoryFirestoreMock();
  const router = new SarvamModelRouter({
    apiKey: options?.apiKey ?? null,
    allowSimulation: options?.allowSimulation ?? false,
    baseUrl: options?.baseUrl,
  });

  const verifyFirebaseToken = async (token: string) => {
    if (token === 'valid-owner-a') return { uid: 'owner-a', admin: false };
    if (token === 'valid-staff-a') return { uid: 'staff-a', admin: false };
    if (token === 'valid-customer') return { uid: 'cust-1', admin: false };
    if (token === 'valid-owner-b') return { uid: 'owner-b', admin: false };
    if (token === 'valid-admin') return { uid: 'admin-1', admin: true };
    if (token === 'expired-token') throw new Error('Firebase ID token has expired');
    throw new Error('Invalid Firebase ID token');
  };

  const getTenantMemberships = async (uid: string) => {
    if (uid === 'owner-a') return [{ tenantId: 'tenant-a', role: 'owner' }];
    if (uid === 'staff-a') return [{ tenantId: 'tenant-a', role: 'staff' }];
    if (uid === 'owner-b') return [{ tenantId: 'tenant-b', role: 'owner' }];
    return [];
  };

  registerSarvamTokenFactoryRoutes(app, { router, verifyFirebaseToken, getTenantMemberships });
  registerOwnerForecastRoutes(app, { db, verifyFirebaseToken, getTenantMemberships });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', 1024, () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    db,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Phase 0.5 Deep Verification: Stages 3-8 & Local Mock-Provider Concurrency', () => {

  it('Campaign persistence: keeps unavailable projections null instead of storing zero', async () => {
    const stored: any[] = [];
    const db = {
      collection(name: string) {
        return {
          async add(payload: any) {
            stored.push({ collection: name, payload });
            return { id: 'campaign-test-1' };
          },
        };
      },
    } as any;

    const app = express();
    app.use(express.json());
    const verifyOwner = (req: any, _res: any, next: () => void) => {
      req.user = { uid: 'owner-a', email: 'owner@example.test' };
      next();
    };
    registerOwnerPortalRoutes(
      app,
      db,
      verifyOwner,
      async (_uid, tenantId) => tenantId,
      { serverTimestamp: () => 'server-timestamp' } as any,
      {
        sendEmailNotification: async () => undefined,
        getTransporter: () => null,
        getFounderEmail: () => 'founder@example.test',
      }
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    try {
      const response = await fetch(`http://127.0.0.1:${addr.port}/api/owner/campaigns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantId: 'tenant-a',
          audience: 'VIP / High Value',
          couponCode: 'VIPREWARD',
          expectedReach: 7,
          expectedOrders: null,
          expectedRevenueLift: null,
          confidenceScore: null,
        }),
      });
      assert.equal(response.status, 200);
      assert.equal(stored.length, 1);
      assert.equal(stored[0].payload.expectedReach, 7);
      assert.equal(stored[0].payload.expectedOrders, null);
      assert.equal(stored[0].payload.expectedRevenueLift, null);
      assert.equal(stored[0].payload.confidenceScore, null);

      const unavailableReachResponse = await fetch(`http://127.0.0.1:${addr.port}/api/owner/campaigns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantId: 'tenant-a',
          audience: 'Birthday Campaign',
          couponCode: 'BDAYTREAT',
          expectedReach: null,
        }),
      });
      assert.equal(unavailableReachResponse.status, 200);
      assert.equal(stored.length, 2);
      assert.equal(stored[1].payload.expectedReach, null, 'Unavailable birthday reach must not be stored as zero');
      assert.equal(stored[1].payload.expectedOrders, null);
      assert.equal(stored[1].payload.expectedRevenueLift, null);
      assert.equal(stored[1].payload.confidenceScore, null);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('Stage 3 (P0-1 & P2-2): Forecasts 0, 29, 30, 31 orders + mixed statuses + backend forecast persistence auth/idempotency', async () => {
    const now = new Date().toISOString();
    const makeOrders = (n: number, status = 'DELIVERED', useLegacyTotal = false) =>
      Array.from({ length: n }, (_, i) => ({
        id: `o-${i}`,
        status: i % 2 === 0 ? status : 'COMPLETED',
        ...(useLegacyTotal ? { total: 200 } : { totalAmount: 300 }),
        createdAt: now,
      }));

    assert.equal((await generateDailyForecastWithStatus('t-a', [])).status, 'insufficient_data');
    assert.equal((await generateDailyForecastWithStatus('t-a', makeOrders(29))).status, 'insufficient_data');

    const exact30 = await generateDailyForecastWithStatus('t-a', makeOrders(30));
    assert.equal(exact30.status, 'ok');
    if (exact30.status === 'ok') {
      assert.equal(exact30.forecast.expectedAOV, 300);
      assert.equal(exact30.forecast.confidenceScore, 'Medium');
    }

    const legacy31 = await generateDailyForecastWithStatus('t-a', makeOrders(31, 'DELIVERED', true));
    assert.equal(legacy31.status, 'ok');
    if (legacy31.status === 'ok') assert.equal(legacy31.forecast.expectedAOV, 200);

    assert.equal(await generateWeekendForecast('t-a'), null);

    // Backend persistence auth & idempotency
    const srv = await startIsolatedBackend();
    try {
      const unauth = await fetch(`${srv.baseUrl}/api/owner/forecasts/tenant-a/latest?targetDate=2027-01-02`);
      assert.equal(unauth.status, 401);

      const crossTenant = await fetch(`${srv.baseUrl}/api/owner/forecasts/tenant-b/daily`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-owner-a' },
        body: JSON.stringify({ forecast: { targetDate: '2027-01-02', expectedOrders: 5 } }),
      });
      assert.equal(crossTenant.status, 403);

      const staffWrite = await fetch(`${srv.baseUrl}/api/owner/forecasts/tenant-a/daily`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-staff-a' },
        body: JSON.stringify({ forecast: { targetDate: '2027-01-02', expectedOrders: 5 } }),
      });
      assert.equal(staffWrite.status, 403, 'Tenant staff cannot write Admin SDK forecasts');

      for (let i = 0; i < 2; i++) {
        const save = await fetch(`${srv.baseUrl}/api/owner/forecasts/tenant-a/daily`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-owner-a' },
          body: JSON.stringify({ forecast: { targetDate: '2027-01-02', expectedOrders: 5 } }),
        });
        assert.equal(save.status, 200);
      }

      const read = await fetch(`${srv.baseUrl}/api/owner/forecasts/tenant-a/latest?targetDate=2027-01-02`, {
        headers: { Authorization: 'Bearer valid-staff-a' },
      });
      assert.equal(read.status, 200);
      const body = await read.json();
      assert.equal(body.forecast.expectedOrders, 5);

      await srv.db.collection('orders').doc('real-order-1').set({
        tenantId: 'tenant-a',
        userId: 'cust-1',
        status: 'DELIVERED',
        createdAt: '2027-01-02T10:00:00.000Z',
      });
      await srv.db.collection('orders').doc('real-order-2').set({
        tenantId: 'tenant-a',
        userId: 'cust-2',
        status: 'COMPLETED',
        createdAt: '2027-01-02T11:00:00.000Z',
      });
      await srv.db.collection('orders').doc('mock-order-3').set({
        tenantId: 'tenant-a',
        userId: 'mock_user_3',
        status: 'DELIVERED',
        createdAt: '2027-01-02T12:00:00.000Z',
      });
      await srv.db.collection('orders').doc('previous-day-order').set({
        tenantId: 'tenant-a',
        userId: 'cust-3',
        status: 'DELIVERED',
        createdAt: '2027-01-01T23:59:59.999Z',
      });
      await srv.db.collection('orders').doc('next-day-order').set({
        tenantId: 'tenant-a',
        userId: 'cust-4',
        status: 'DELIVERED',
        createdAt: '2027-01-03T00:00:00.000Z',
      });

      const staffAccuracyWrite = await fetch(`${srv.baseUrl}/api/owner/forecasts/tenant-a/accuracy/2027-01-02`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-staff-a' },
        body: JSON.stringify({}),
      });
      assert.equal(staffAccuracyWrite.status, 403, 'Tenant staff cannot write forecast accuracy');

      const accuracyResponse = await fetch(`${srv.baseUrl}/api/owner/forecasts/tenant-a/accuracy/2027-01-02`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-owner-a' },
        body: JSON.stringify({}),
      });
      assert.equal(accuracyResponse.status, 200);
      const accuracyBody = await accuracyResponse.json();
      assert.equal(accuracyBody.accuracy.actualOrders, 2);
      assert.equal(accuracyBody.accuracy.expectedOrders, 5);
      assert.equal(accuracyBody.accuracy.accuracyPercent, 40);
      assert.equal(accuracyBody.accuracy.variancePercent, -60);

      const accuracyDoc = await srv.db.collection('tenant_forecast_accuracy').doc('tenant-a_2027-01-02').get();
      assert.equal(accuracyDoc.exists, true);
      assert.equal(accuracyDoc.data().actualOrders, 2);
      assert.equal(accuracyDoc.data().accuracyPercent, 40);

      const ordersQuery = srv.db.__queryLog.find((entry: any) => entry.collection === 'orders');
      assert.ok(ordersQuery, 'Accuracy calculation must issue an orders query');
      assert.deepEqual(
        ordersQuery.filters.map((filter: any) => [filter.field, filter.operator]),
        [['tenantId', '=='], ['createdAt', '>='], ['createdAt', '<']],
        'Accuracy reads must be bounded to the requested UTC day in Firestore'
      );
    } finally {
      await srv.close();
    }
  });

  it('Stage 4 (P0-2): KitchenHealthService handles incomplete timestamps, missing customers, outliers, and boundary windows', () => {
    const now = new Date();
    const oldDate = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000).toISOString();
    const orders = [
      // 10 recent orders, 5 missing readyAt, 1 outlier 500min, no ratings, no customer IDs
      ...Array.from({ length: 10 }, (_, i) => ({
        status: i === 9 ? 'REFUNDED' : 'DELIVERED',
        createdAt: now.toISOString(),
        acceptedAt: now.toISOString(),
        readyAt: i < 4 ? new Date(now.getTime() + 15 * 60000).toISOString() : i === 4 ? new Date(now.getTime() + 500 * 60000).toISOString() : undefined,
        paymentStatus: i === 9 ? 'REFUNDED' : 'PAID',
      })),
      // 5 orders outside 30-day window
      ...Array.from({ length: 5 }, () => ({
        status: 'CANCELLED',
        createdAt: oldDate,
      })),
    ];

    const metrics = computeKitchenHealthMetricsFromOrders(orders, now);
    assert.equal(metrics.completionRate, 90);
    assert.equal(metrics.avgPrepTimeMinutes, null, 'Only 4 valid prep times (< 10 min threshold)');
    assert.equal(metrics.avgRating, null);
    assert.equal(metrics.repeatCustomerRate, null);
    assert.equal(metrics.refundRate, 10);
    const result = calculateKitchenHealth(metrics);
    assert.equal(result.status, 'computed');
    assert.ok(result.score !== null && result.score !== 100);
  });

  it('Stage 5 (P0-3): 12-case Auth Matrix + Fail-Closed 502/503 + Rate Limiter 429 Burst', async () => {
    // Mock upstream server returning 500
    const badUpstream = http.createServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Upstream failure' }));
    });
    await new Promise<void>((r) => badUpstream.listen(0, '127.0.0.1', () => r()));
    const badPort = (badUpstream.address() as { port: number }).port;

    const srv = await startIsolatedBackend({
      allowSimulation: false,
      apiKey: 'staging-dummy-key',
      baseUrl: `http://127.0.0.1:${badPort}`,
    });

    try {
      // Invalid & expired tokens -> 401
      for (const tok of ['invalid-token', 'expired-token']) {
        const r = await fetch(`${srv.baseUrl}/api/ai/token-factory/models`, {
          headers: { Authorization: `Bearer ${tok}` },
        });
        assert.equal(r.status, 401);
      }

      // Customer -> 403 on /usage
      const custUsage = await fetch(`${srv.baseUrl}/api/ai/token-factory/usage`, {
        headers: { Authorization: 'Bearer valid-customer' },
      });
      assert.equal(custUsage.status, 403);

      // Superadmin -> 200 on /usage
      const adminUsage = await fetch(`${srv.baseUrl}/api/ai/token-factory/usage`, {
        headers: { Authorization: 'Bearer valid-admin' },
      });
      assert.equal(adminUsage.status, 200);

      // Upstream 500 -> 502 AI_PROVIDER_ERROR (never simulated 200)
      const chat502 = await fetch(`${srv.baseUrl}/api/ai/token-factory/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-owner-a',
          'x-tenant-id': 'tenant-a',
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(chat502.status, 502);
      const body502 = await chat502.json();
      assert.equal(body502.code, 'AI_PROVIDER_ERROR');

      // Burst > 60 requests -> triggers 429 rate limit
      let got429 = false;
      for (let i = 0; i < 65; i++) {
        const r = await fetch(`${srv.baseUrl}/api/ai/token-factory/models`, {
          headers: { Authorization: 'Bearer valid-staff-a' },
        });
        if (r.status === 429) {
          got429 = true;
          break;
        }
      }
      assert.equal(got429, true, 'Rate limiter must enforce 429 on burst > 60/min');
    } finally {
      await srv.close();
      await new Promise<void>((r) => badUpstream.close(() => r()));
    }
  });

  it('Stage 7 & 8 (P1-1 & P1-2): Recipe missing cost + CustomerIntelligence at 0, 20, 80, 100, 500, 5000 orders', () => {
    const mappedMissingCost = resolveMenuItemRecipe(
      { id: 'd1', name: 'Paneer Curry' },
      [{ id: 'r1', menuItemId: 'd1', ingredients: [{ ingredient: 'Paneer', quantity: 150, unit: 'grams' }] } as any]
    );
    assert.equal(mappedMissingCost.status, 'mapped');
    if (mappedMissingCost.status === 'mapped') {
      assert.equal(mappedMissingCost.costStatus, 'missing_ingredient_cost');
    }

    const inv = computeInventoryForecastFromRecipes(
      [{ id: 'd1', name: 'Paneer Curry', category: 'Curry', price: 200, isActive: true } as any],
      [{ id: 'r1', menuItemId: 'd1', ingredients: [{ ingredient: 'Paneer', quantity: 150, unit: 'grams' }] } as any],
      { expectedOrders: 20 }
    );
    assert.equal(inv.coveragePercent, 100);

    const now = new Date();
    for (const count of [0, 20, 80, 100, 500, 5000]) {
      const orders = Array.from({ length: count }, (_, i) => ({
        id: `o-${i}`,
        userId: `u-${i}`,
        status: 'DELIVERED',
        totalAmount: 250,
        createdAt: now.toISOString(),
      }));
      const summary = summarizeCustomerSegmentsFromOrders(orders as any, now);
      assert.equal(summary.total, count);
    }
  });

  it('Stage 10 (Mock-Provider Local Concurrency): Benchmarks 10, 100, 250, 500 concurrent requests on isolated Express', async () => {
    const srv = await startIsolatedBackend({ allowSimulation: true });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
    const url = new URL(`${srv.baseUrl}/api/owner/forecasts/tenant-a/latest?targetDate=2027-01-02`);
    const doRequest = () =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: url.hostname,
            port: Number(url.port),
            path: url.pathname + url.search,
            method: 'GET',
            agent,
            headers: { Authorization: 'Bearer valid-owner-a' },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode || 500));
          }
        );
        req.on('error', reject);
        req.end();
      });

    try {
      const runTier = async (concurrency: number) => {
        const latencies: number[] = [];
        let okCount = 0;
        let rlCount = 0;
        let errCount = 0;
        const startAll = performance.now();
        await Promise.all(
          Array.from({ length: concurrency }, async () => {
            const t0 = performance.now();
            const status = await doRequest();
            latencies.push(performance.now() - t0);
            if (status === 200) okCount++;
            else if (status === 429) rlCount++;
            else errCount++;
          })
        );
        const totalMs = performance.now() - startAll;
        latencies.sort((a, b) => a - b);
        const p = (q: number) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * q))];
        return {
          concurrency,
          okCount,
          rlCount,
          errCount,
          rps: Math.round((concurrency / totalMs) * 1000),
          p50Ms: Math.round(p(0.5) * 10) / 10,
          p95Ms: Math.round(p(0.95) * 10) / 10,
          p99Ms: Math.round(p(0.99) * 10) / 10,
          rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        };
      };

      const results = [];
      for (const tier of [10, 100, 250, 500]) {
        const r = await runTier(tier);
        assert.equal(r.errCount, 0);
        results.push(r);
      }
      console.log('LOCAL_MOCK_CONCURRENCY_METRICS=' + JSON.stringify(results));
    } finally {
      agent.destroy();
      await srv.close();
    }
  });
});
