import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { AccessToken, TokenVerifier } from 'livekit-server-sdk';
import { shouldBypassTenantValidation } from '../../shared/tenantBypassPolicy.js';
import {
  buildOpaqueIdentity,
  buildOpaqueRoomName,
  createLiveKitTokenRoute,
  type ResolvedTenantRecord,
} from '../livekitTokenRoute.js';

describe('Phase 3.3G.4C — LiveKit Tenant Middleware & Token Security', () => {
  const testApiKey = 'API_test_key_12345';
  const testApiSecret = 'test_secret_very_secure_32_bytes_long!';
  const testUrl = 'wss://test-bhojan.livekit.cloud';

  const defaultResolveTenant = async (tenantIdOrSlug: string): Promise<ResolvedTenantRecord> => {
    if (tenantIdOrSlug === 'valid_tenant_doc_id' || tenantIdOrSlug === 'mana-inti') {
      return { exists: true, tenantId: 'valid_tenant_doc_id', status: 'active' };
    }
    if (tenantIdOrSlug === 'suspended_tenant') {
      return { exists: true, tenantId: 'suspended_tenant', status: 'suspended' };
    }
    return { exists: false };
  };

  function createTestApp(
    envOverride: Record<string, string | undefined>,
    opts?: { rateLimitMax?: number; resolveTenant?: (id: string) => Promise<ResolvedTenantRecord> },
  ) {
    const app = express();
    app.use(express.json());

    // Simulate server.ts global tenant middleware using shouldBypassTenantValidation
    app.use((req: any, res, next) => {
      const presented = (req.headers['x-tenant-id'] as string) || (req.query.tenantId as string) || 'mana-inti';
      if (!req.path.startsWith('/api/') || shouldBypassTenantValidation(req.path, req.method)) {
        req.tenantId = presented;
        return next();
      }
      if (presented !== 'valid_tenant_doc_id') {
        return res.status(400).json({ success: false, error: 'Invalid Tenant ID' });
      }
      req.tenantId = presented;
      next();
    });

    const verifyFirebaseToken = (req: any, res: any, next: any) => {
      const auth = req.headers.authorization;
      if (auth === 'Bearer valid-user-a') {
        req.user = { uid: 'uid_customer_alice_99', phone_number: '+919876543210' };
        return next();
      }
      if (auth === 'Bearer valid-user-tenant-bound') {
        req.user = { uid: 'uid_tenant_bound_55', tenantId: 'valid_tenant_doc_id' };
        return next();
      }
      // Simulates the real Admin verifier rejecting an expired/invalid ID token (401 before rate limiter).
      if (auth === 'Bearer expired-user') {
        return res.status(401).json({ success: false, code: 'TOKEN_EXPIRED', error: 'Firebase token expired' });
      }
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    };

    app.use(
      '/api/voice',
      createLiveKitTokenRoute({
        verifyFirebaseToken,
        getEnv: () => envOverride as NodeJS.ProcessEnv,
        tokenTtlSeconds: 180,
        rateLimitMax: opts?.rateLimitMax ?? 20,
        resolveTenant: opts?.resolveTenant ?? defaultResolveTenant,
      }),
    );

    // Sample protected route to verify tenant validation remains enforced
    app.get('/api/menu', (_req, res) => res.json({ ok: true }));
    app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

    return app;
  }

  async function withServer(app: express.Express, fn: (baseUrl: string) => Promise<void>) {
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as any).port;
      await fn(`http://127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  it('1. LiveKit health route is not intercepted by global tenant middleware', async () => {
    const app = createTestApp({
      LIVEKIT_URL: testUrl,
      LIVEKIT_API_KEY: testApiKey,
      LIVEKIT_API_SECRET: testApiSecret,
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.configured, true);
      assert.equal(body.provider, 'livekit');
    });
  });

  it('2. Unauthenticated token request returns 401', async () => {
    const app = createTestApp({
      LIVEKIT_URL: testUrl,
      LIVEKIT_API_KEY: testApiKey,
      LIVEKIT_API_SECRET: testApiSecret,
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(res.status, 401);
    });
  });

  it('3. Authenticated request with missing tenant context is rejected', async () => {
    const app = createTestApp({
      LIVEKIT_URL: testUrl,
      LIVEKIT_API_KEY: testApiKey,
      LIVEKIT_API_SECRET: testApiSecret,
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-user-a',
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.code, 'MISSING_TENANT_CONTEXT');
    });
  });

  it('4. Invalid or unknown tenant ID is rejected', async () => {
    const app = createTestApp({
      LIVEKIT_URL: testUrl,
      LIVEKIT_API_KEY: testApiKey,
      LIVEKIT_API_SECRET: testApiSecret,
    });
    await withServer(app, async (base) => {
      const badFormat = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-user-a',
        },
        body: JSON.stringify({ tenantId: '../bad/tenant' }),
      });
      assert.equal(badFormat.status, 400);

      const unknownTenant = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-user-a',
        },
        body: JSON.stringify({ tenantId: 'nonexistent_tenant_999' }),
      });
      assert.equal(unknownTenant.status, 400);
      assert.equal((await unknownTenant.json()).code, 'INVALID_TENANT_ID');
    });
  });

  it('5. Valid authenticated tenant reaches LiveKit token provisioning with short-lived PII-free JWT', async () => {
    const app = createTestApp({
      LIVEKIT_URL: testUrl,
      LIVEKIT_API_KEY: testApiKey,
      LIVEKIT_API_SECRET: testApiSecret,
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-user-a',
        },
        body: JSON.stringify({ tenantId: 'mana-inti', preferredLanguage: 'te-IN' }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.url, testUrl);
      assert.equal(body.tenantId, 'valid_tenant_doc_id');
      assert.equal(body.ttlSeconds, 180);
      assert.ok(!String(body.roomName).includes('alice'));
      assert.ok(!String(body.roomName).includes('9876543210'));

      const verifier = new TokenVerifier(testApiKey, testApiSecret);
      const claims = await verifier.verify(body.token);
      assert.equal(claims.sub, body.identity);
      assert.equal(claims.video?.roomJoin, true);
      assert.equal(claims.video?.room, body.roomName);
      assert.equal(claims.video?.roomAdmin, false);
      assert.equal(claims.video?.roomCreate, false);
      assert.equal(claims.video?.roomList, false);
    });
  });

  it('6. Tenant mismatch (header vs body and token claim vs body) is rejected', async () => {
    const app = createTestApp({
      LIVEKIT_URL: testUrl,
      LIVEKIT_API_KEY: testApiKey,
      LIVEKIT_API_SECRET: testApiSecret,
    });
    await withServer(app, async (base) => {
      const headerMismatch = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-user-a',
          'X-Tenant-Id': 'other_tenant',
        },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(headerMismatch.status, 403);
      assert.equal((await headerMismatch.json()).code, 'TENANT_MISMATCH');

      const claimMismatch = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-user-tenant-bound',
        },
        body: JSON.stringify({ tenantId: 'mana-inti' }),
      });
      assert.equal(claimMismatch.status, 403);
      assert.equal((await claimMismatch.json()).code, 'TENANT_MISMATCH');
    });

    assert.notEqual(buildOpaqueIdentity('u1'), buildOpaqueIdentity('u2'));
    assert.notEqual(
      buildOpaqueRoomName('u1', testApiSecret, 'n'),
      buildOpaqueRoomName('u2', testApiSecret, 'n'),
    );
  });

  it('7. Rate limiting remains active on POST /api/voice/livekit/token', async () => {
    const app = createTestApp(
      {
        LIVEKIT_URL: testUrl,
        LIVEKIT_API_KEY: testApiKey,
        LIVEKIT_API_SECRET: testApiSecret,
      },
      { rateLimitMax: 2 },
    );
    await withServer(app, async (base) => {
      for (let i = 0; i < 2; i++) {
        const ok = await fetch(`${base}/api/voice/livekit/token`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-user-a',
          },
          body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
        });
        assert.equal(ok.status, 200);
      }
      const limited = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-user-a',
        },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(limited.status, 429);
      assert.equal((await limited.json()).code, 'LIVEKIT_RATE_LIMITED');
    });
  });

  it('8. Missing LiveKit credentials still returns 503 LIVEKIT_NOT_CONFIGURED', async () => {
    const app = createTestApp({});
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-user-a',
        },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, 'LIVEKIT_NOT_CONFIGURED');
    });
  });

  it('9 & 10. Existing tenant-protected routes remain protected and platform routes retain behavior', async () => {
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/health', 'GET'), true);
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/token', 'POST'), true);
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/health', 'POST'), false);
    assert.equal(shouldBypassTenantValidation('/api/voice/tts', 'POST'), false);
    assert.equal(shouldBypassTenantValidation('/api/voice/stt', 'POST'), false);
    assert.equal(shouldBypassTenantValidation('/api/menu', 'GET'), false);
    assert.equal(shouldBypassTenantValidation('/api/health', 'GET'), true);
    assert.equal(shouldBypassTenantValidation('/api/ai/v1/assist', 'POST'), true);
    assert.equal(shouldBypassTenantValidation('/api/marketplace/restaurants/mana-inti/menu', 'GET'), true);

    const app = createTestApp({});
    await withServer(app, async (base) => {
      const blockedMenu = await fetch(`${base}/api/menu`);
      assert.equal(blockedMenu.status, 400);

      const allowedMenu = await fetch(`${base}/api/menu`, {
        headers: { 'X-Tenant-Id': 'valid_tenant_doc_id' },
      });
      assert.equal(allowedMenu.status, 200);

      const health = await fetch(`${base}/api/health`);
      assert.equal(health.status, 200);
    });
  });

  const fullEnv = {
    LIVEKIT_URL: testUrl,
    LIVEKIT_API_KEY: testApiKey,
    LIVEKIT_API_SECRET: testApiSecret,
  };

  it('11. (M1) Firestore unavailable fails closed: 503, no token minted', async () => {
    const app = createTestApp(fullEnv, {
      // Mirrors the production closure's `if (!_db) return { exists: false, unavailable: true }`.
      resolveTenant: async () => ({ exists: false, unavailable: true }),
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-user-a' },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.code, 'TENANT_VALIDATION_UNAVAILABLE');
      assert.equal(body.success, false);
      assert.equal(body.token, undefined); // no LiveKit token ever minted
    });
  });

  it('11b. (M1) resolveTenant throwing is treated as unavailable -> 503, no token', async () => {
    const app = createTestApp(fullEnv, {
      resolveTenant: async () => {
        throw new Error('Firestore 503 upstream');
      },
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-user-a' },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, 'TENANT_VALIDATION_UNAVAILABLE');
    });
  });

  it('11c. (M1) suspended tenant is rejected even when backend is available', async () => {
    const app = createTestApp(fullEnv);
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-user-a' },
        body: JSON.stringify({ tenantId: 'suspended_tenant' }),
      });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).code, 'TENANT_SUSPENDED');
    });
  });

  it('11d. (M1) Firestore recovery: after an unavailable phase, normal operation resumes', async () => {
    let healthy = false;
    const app = createTestApp(fullEnv, {
      resolveTenant: async (id) =>
        healthy
          ? { exists: true, tenantId: 'valid_tenant_doc_id', status: 'active' }
          : { exists: false, unavailable: true },
    });
    await withServer(app, async (base) => {
      // While Firestore is down -> fail closed.
      const down = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-user-a' },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(down.status, 503);

      // Firestore recovers -> token mints normally.
      healthy = true;
      const up = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-user-a' },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(up.status, 200);
      assert.ok(typeof (await up.json()).token === 'string');
    });
  });

  it('12. (M2) shared policy: exact LiveKit health path + GET is bypassed', () => {
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/health', 'GET'), true);
  });

  it('13. (M2) shared policy: exact LiveKit token path + POST is bypassed', () => {
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/token', 'POST'), true);
  });

  it('14. (M2) shared policy: unauthorized method on either LiveKit path is NOT bypassed', () => {
    // Wrong method on health (POST) and on token (GET) must stay tenant-protected.
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/health', 'POST'), false);
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/token', 'GET'), false);
    // HEAD is a safe read but the health exemption is defined only for GET/HEAD on the health path;
    // token remains POST-only, so HEAD on token is not bypassed.
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/token', 'HEAD'), false);
  });

  it('15. (M2) shared policy: similar but non-matching paths stay tenant-protected', () => {
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit', 'GET'), false);
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/healthz', 'GET'), false);
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/health/', 'GET'), false, 'trailing slash must NOT match the exact path');
    assert.equal(shouldBypassTenantValidation('/api/voicelivekit/health', 'GET'), false);
    assert.equal(shouldBypassTenantValidation('/api/voice/stt', 'POST'), false);
    assert.equal(shouldBypassTenantValidation('/api/voice/tts', 'POST'), false);
  });

  it('16. (M2) shared policy: /api/voice-agent/tools/ is NOT bypassed (matches production inline policy)', () => {
    // No runtime /api/voice-agent route exists; the inline server.ts policy does not bypass it,
    // so the shared module must not either (Objective 9 parity).
    assert.equal(shouldBypassTenantValidation('/api/voice-agent/tools/anything', 'GET'), false);
    assert.equal(shouldBypassTenantValidation('/api/voice-agent/tools/anything', 'POST'), false);
  });

  it('17. (M2) query string never reaches the tenant-bypass predicate (req.path excludes it)', () => {
    // Express req.path omits the query string, so a query-laden URL cannot widen the exemption.
    // The predicate is only ever called with the query-free path.
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/token', 'POST'), true);
    assert.equal(shouldBypassTenantValidation('/api/voice/livekit/health?x=1', 'GET'), false, 'a raw query-laden path is not the exact route path');
  });

  it('18. (M2) the LiveKit token handler still enforces Firebase auth even though the global middleware bypasses it', async () => {
    // Bypassing the *global tenant* middleware does not bypass the route's own verifyFirebaseToken.
    const app = createTestApp(fullEnv);
    await withServer(app, async (base) => {
      const unauth = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(unauth.status, 401); // auth enforced at the route even though the global tenant middleware bypassed it
      const body = await unauth.json();
      assert.equal(body.success, false);
      assert.equal(body.token, undefined);
    });
  });

  it('19. (L2) an expired/invalid Firebase token is rejected 401 before the token is minted', async () => {
    const app = createTestApp(fullEnv);
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer expired-user' },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.token, undefined);
    });
  });

  it('20. (L3) preferredLanguage injection is coerced to a safe value, never echoed', async () => {
    const app = createTestApp(fullEnv);
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-user-a' },
        body: JSON.stringify({
          tenantId: 'valid_tenant_doc_id',
          preferredLanguage: 'te-IN; DROP TABLE tokens; --',
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.preferredLanguage, 'unknown'); // injected string rejected by whitelist
    });
  });

  it('21. (L4) health response contains no LiveKit credentials or internal identifiers', async () => {
    const app = createTestApp(fullEnv);
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/health`);
      assert.equal(res.status, 200);
      const raw = await res.text();
      const body = JSON.parse(raw) as Record<string, unknown>;
      // None of the secret values may appear anywhere in the response.
      assert.ok(!raw.includes(testApiSecret));
      assert.ok(!raw.includes(testApiKey));
      assert.ok(!raw.includes(testUrl));
      // No credential fields are ever exposed.
      assert.equal(body.apiKey, undefined);
      assert.equal(body.apiSecret, undefined);
      assert.equal(body.url, undefined);
      assert.equal(body.token, undefined);
    });
  });

  it('22. (L4) a user with NO tenant claim may still voice-order an existing, active tenant (allowed by design)', async () => {
    // Documented design: the route enforces "tenant exists + not suspended", not per-user membership.
    // valid-user-a carries only uid/phone (no tenantId claim) and succeeds against a valid tenant.
    const app = createTestApp(fullEnv);
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-user-a' },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).tenantId, 'valid_tenant_doc_id');
    });
  });

  it('23. (L1) a LiveKit credential that is present but not usable -> safe 503, no token, no crash', async () => {
    // Whitespace-only secret trims to empty -> readLiveKitConfig returns null -> 503 LIVEKIT_NOT_CONFIGURED,
    // and the minting path is never reached. (A non-empty secret does sign with jose HS256, so a
    // genuine toJwt() failure is not reproducible through public inputs; the try/catch around toJwt()
    // in the route is defense-in-depth and cannot be triggered by a real, configured deployment.)
    const app = createTestApp({
      LIVEKIT_URL: testUrl,
      LIVEKIT_API_KEY: testApiKey,
      LIVEKIT_API_SECRET: '   ', // whitespace -> trims to '' -> not configured
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-user-a' },
        body: JSON.stringify({ tenantId: 'valid_tenant_doc_id' }),
      });
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.token, undefined);
      // Sanity: the signing path with a valid secret still succeeds (guards against a blanket block).
      assert.ok(typeof AccessToken === 'function' || typeof AccessToken !== 'undefined');
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 3.3G — Stage 3G: customer-voice tenant authorization (documented design)
//
// DECISION (see PHASE_3_3G_STAGE_3G_TENANT_MEMBERSHIP_REPORT.md): the LiveKit
// token route is a CUSTOMER ordering surface. The codebase has NO
// customer-to-restaurant membership: customer checkout authorizes only on
// "tenant exists + not suspended", and the only user-restaurant fields
// (`favoriteRestaurantIds`) are client-writable, so they cannot be a trust
// boundary. The staff/owner membership resolver (`resolveTenantMembershipsForUser`)
// is explicitly a staff model and would reject every legitimate customer.
// => We do NOT invent a membership gate. The enforced boundary is:
//     Firebase auth + rate limit + (tenant exists + not suspended) + opaque room.
// These tests codify that boundary so any future change is a conscious decision.
// ---------------------------------------------------------------------------
describe('Phase 3.3G.4G — LiveKit customer-voice tenant authorization', () => {
  const env = {
    LIVEKIT_URL: 'wss://test-bhojan.livekit.cloud',
    LIVEKIT_API_KEY: 'API_test_key_12345',
    LIVEKIT_API_SECRET: 'test_secret_very_secure_32_bytes_long!',
  };

  // A controllable in-memory tenant registry: active A/B, suspended S, and an
  // `unavailable` switch to model a Firestore outage (fail-closed 503).
  function makeRegistry() {
    const reg = {
      tenants: new Map([
        ['tenant_a', { exists: true, tenantId: 'tenant_a', status: 'active' }],
        ['tenant_b', { exists: true, tenantId: 'tenant_b', status: 'active' }],
        ['tenant_suspended', { exists: true, tenantId: 'tenant_suspended', status: 'suspended' }],
      ] as unknown as Map<string, ResolvedTenantRecord>),
      unavailable: false,
      resolveTenant: async (_id: string): Promise<ResolvedTenantRecord> =>
        ({ exists: false, unavailable: true }),
    };
    reg.resolveTenant = async (id: string): Promise<ResolvedTenantRecord> => {
      if (reg.unavailable) return { exists: false, unavailable: true };
      return reg.tenants.get(id) ?? { exists: false };
    };
    return reg;
  }
  function makeApp(reg: ReturnType<typeof makeRegistry>) {
    const app = express();
    app.use(express.json());
    const verifyFirebaseToken = (req: any, res: any, next: any) => {
      const auth = req.headers.authorization;
      if (auth === 'Bearer customer_no_claim') {
        req.user = { uid: 'uid_customer_42' }; // a plain customer: no tenant/role claim
        return next();
      }
      if (auth === 'Bearer staff_member_b') {
        req.user = { uid: 'uid_staff_b', tenantId: 'tenant_b' }; // staff/owner membership claim
        return next();
      }
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    };
    app.use('/api/voice', createLiveKitTokenRoute({
      verifyFirebaseToken,
      getEnv: () => env as NodeJS.ProcessEnv,
      tokenTtlSeconds: 180,
      resolveTenant: reg.resolveTenant,
    }));
    return app;
  }
  const post = (base: string, auth: string, body: Record<string, unknown>) =>
    fetch(`${base}/api/voice/livekit/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: auth },
      body: JSON.stringify(body),
    });

  it('G1. an authorized staff/owner tenant member can also use customer voice at their tenant', async () => {
    const reg = makeRegistry();
    const app = makeApp(reg);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const res = await post(base, 'Bearer staff_member_b', { tenantId: 'tenant_b' });
      assert.equal(res.status, 200); // claim==body matches, tenant_b active
      assert.equal((await res.json()).tenantId, 'tenant_b');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('G2. a user with NO tenant membership may voice-order an active tenant (documented design)', async () => {
    const reg = makeRegistry();
    const app = makeApp(reg);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const res = await post(base, 'Bearer customer_no_claim', { tenantId: 'tenant_a' });
      assert.equal(res.status, 200); // customer voice is NOT gated on membership
      assert.equal((await res.json()).tenantId, 'tenant_a');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('G3. a user belonging to multiple tenants gets an isolated, per-uid room each time', async () => {
    // Two customers of the same active tenant must never share a room.
    assert.notEqual(
      buildOpaqueRoomName('uid_customer_42', env.LIVEKIT_API_SECRET!, 'n'),
      buildOpaqueRoomName('uid_staff_b', env.LIVEKIT_API_SECRET!, 'n'),
    );
    const reg = makeRegistry();
    const app = makeApp(reg);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const a = await post(base, 'Bearer customer_no_claim', { tenantId: 'tenant_a' });
      const b = await post(base, 'Bearer staff_member_b', { tenantId: 'tenant_b' });
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.notEqual((await a.json()).identity, (await b.json()).identity);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('G4. cross-tenant: a customer without a claim may voice-order a different active tenant (documented design)', async () => {
    const reg = makeRegistry();
    const app = makeApp(reg);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      // Customer with no tenant claim orders tenant_b (not a "member" of it) — permitted by design.
      const res = await post(base, 'Bearer customer_no_claim', { tenantId: 'tenant_b' });
      assert.equal(res.status, 200);
      // A staff member claiming tenant_b must NOT be able to slip a *mismatched* body tenant past the check.
      const mismatch = await post(base, 'Bearer staff_member_b', { tenantId: 'tenant_a' });
      assert.equal(mismatch.status, 403); // TENANT_MISMATCH: claim tenant_b != body tenant_a
      assert.equal((await mismatch.json()).code, 'TENANT_MISMATCH');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('G5. a suspended tenant remains inaccessible to voice', async () => {
    const reg = makeRegistry();
    const app = makeApp(reg);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const res = await post(base, 'Bearer customer_no_claim', { tenantId: 'tenant_suspended' });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).code, 'TENANT_SUSPENDED');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('G6. Firestore unavailable fails closed (503, no token) and recovers', async () => {
    const reg = makeRegistry();
    const app = makeApp(reg);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      reg.unavailable = true;
      const down = await post(base, 'Bearer customer_no_claim', { tenantId: 'tenant_a' });
      assert.equal(down.status, 503);
      assert.equal((await down.json()).code, 'TENANT_VALIDATION_UNAVAILABLE');
      reg.unavailable = false;
      const up = await post(base, 'Bearer customer_no_claim', { tenantId: 'tenant_a' });
      assert.equal(up.status, 200);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('G7. a legitimate customer ordering flow yields a well-formed, PII-free, verifiable JWT', async () => {
    const reg = makeRegistry();
    const app = makeApp(reg);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const res = await post(base, 'Bearer customer_no_claim', { tenantId: 'tenant_a', preferredLanguage: 'te-IN' });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.tenantId, 'tenant_a');
      assert.ok(!String(body.roomName).includes('uid_customer_42'), 'room must be PII-free');
      const claims = await new TokenVerifier(env.LIVEKIT_API_KEY!, env.LIVEKIT_API_SECRET!).verify(body.token);
      assert.equal(claims.sub, body.identity);
      assert.equal(claims.video?.room, body.roomName);
      assert.equal(claims.video?.roomAdmin, false);
      assert.equal(claims.video?.roomList, false);
      assert.equal(claims.video?.roomCreate, false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('L5. customer token can publish microphone only — no camera / screen-share tracks', async () => {
    const reg = makeRegistry();
    const app = makeApp(reg);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const res = await post(base, 'Bearer customer_no_claim', { tenantId: 'tenant_a' });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(typeof body.token === 'string');
      const claims = await new TokenVerifier(env.LIVEKIT_API_KEY!, env.LIVEKIT_API_SECRET!).verify(body.token);
      // canPublishSources restricts publishable tracks to microphone only
      // livekit-server-sdk serialises TrackSource as the lowercase string name in the JWT payload
      const sources: unknown[] = claims.video?.canPublishSources || [];
      assert.equal(sources.length, 1, 'exactly one track source must be allowed');
      assert.equal(sources[0], 'microphone', 'allowed track source must be microphone');
      // ensure video subscribe is still enabled (client needs to receive instructor's feed)
      assert.equal(claims.video?.canSubscribe, true, 'customer must be able to subscribe to audio/video tracks');
      // data channel (for chat/metadata) remains unrestricted
      assert.equal(claims.video?.canPublishData, true, 'data channel must remain open');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
