import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { TokenVerifier } from 'livekit-server-sdk';
import { shouldBypassTenantValidation } from '../../shared/tenantBypassPolicy.js';
import {
  buildOpaqueIdentity,
  buildOpaqueRoomName,
  createLiveKitTokenRoute,
} from '../livekitTokenRoute.js';

describe('Phase 3.3G.4C — LiveKit Tenant Middleware & Token Security', () => {
  const testApiKey = 'API_test_key_12345';
  const testApiSecret = 'test_secret_very_secure_32_bytes_long!';
  const testUrl = 'wss://test-bhojan.livekit.cloud';

  function createTestApp(
    envOverride: Record<string, string | undefined>,
    opts?: { rateLimitMax?: number },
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
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    };

    app.use(
      '/api/voice',
      createLiveKitTokenRoute({
        verifyFirebaseToken,
        getEnv: () => envOverride as NodeJS.ProcessEnv,
        tokenTtlSeconds: 180,
        rateLimitMax: opts?.rateLimitMax ?? 20,
        resolveTenant: async (tenantIdOrSlug: string) => {
          if (tenantIdOrSlug === 'valid_tenant_doc_id' || tenantIdOrSlug === 'mana-inti') {
            return { exists: true, tenantId: 'valid_tenant_doc_id', status: 'active' };
          }
          if (tenantIdOrSlug === 'suspended_tenant') {
            return { exists: true, tenantId: 'suspended_tenant', status: 'suspended' };
          }
          return { exists: false };
        },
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
});
