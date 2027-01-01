import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { registerSarvamTokenFactoryRoutes } from '../sarvamTokenFactoryRoutes.js';
import { SarvamModelRouter } from '../sarvamModelRouter.js';

async function startTestServer(router: SarvamModelRouter) {
  const app = express();
  app.use(express.json());
  registerSarvamTokenFactoryRoutes(app, {
    router,
    verifyFirebaseToken: async (token: string) => {
      if (token === 'owner-a-token') return { uid: 'owner-a', admin: false };
      if (token === 'staff-a-token') return { uid: 'staff-a', admin: false };
      if (token === 'admin-token') return { uid: 'superadmin', admin: true };
      throw new Error('Invalid token');
    },
    getTenantMemberships: async (uid: string) => {
      if (uid === 'owner-a') return [{ tenantId: 'tenant-a', role: 'owner' }];
      if (uid === 'staff-a') return [{ tenantId: 'tenant-a', role: 'staff' }];
      return [];
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('P0-3: Sarvam Token Factory Security & Fail-Closed Contract', () => {
  it('1. Rejects unauthenticated requests on /chat, /models, and /usage with 401', async () => {
    const router = new SarvamModelRouter({ apiKey: null, allowSimulation: false });
    const srv = await startTestServer(router);
    try {
      const rChat = await fetch(`${srv.baseUrl}/api/ai/token-factory/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(rChat.status, 401);

      const rModels = await fetch(`${srv.baseUrl}/api/ai/token-factory/models`);
      assert.equal(rModels.status, 401);

      const rUsage = await fetch(`${srv.baseUrl}/api/ai/token-factory/usage`);
      assert.equal(rUsage.status, 401);
    } finally {
      await srv.close();
    }
  });

  it('2. Blocks cross-tenant /chat spoofing with 403', async () => {
    const router = new SarvamModelRouter({ apiKey: null, allowSimulation: true });
    const srv = await startTestServer(router);
    try {
      const res = await fetch(`${srv.baseUrl}/api/ai/token-factory/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner-a-token',
          'x-tenant-id': 'tenant-b',
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
      });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.code, 'FORBIDDEN_TENANT');
    } finally {
      await srv.close();
    }
  });

  it('3. Blocks non-owner/staff from /usage and blocks cross-tenant usage queries with 403', async () => {
    const router = new SarvamModelRouter({ apiKey: null, allowSimulation: true });
    const srv = await startTestServer(router);
    try {
      const staffRes = await fetch(`${srv.baseUrl}/api/ai/token-factory/usage`, {
        headers: { Authorization: 'Bearer staff-a-token' },
      });
      assert.equal(staffRes.status, 403);

      const crossRes = await fetch(`${srv.baseUrl}/api/ai/token-factory/usage?tenantId=tenant-b`, {
        headers: { Authorization: 'Bearer owner-a-token' },
      });
      assert.equal(crossRes.status, 403);

      const ownerRes = await fetch(`${srv.baseUrl}/api/ai/token-factory/usage`, {
        headers: { Authorization: 'Bearer owner-a-token' },
      });
      assert.equal(ownerRes.status, 200);
      const ownerBody = await ownerRes.json();
      assert.equal(ownerBody.tenantId, 'tenant-a');
    } finally {
      await srv.close();
    }
  });

  it('4. Fails closed with 503 AI_PROVIDER_UNAVAILABLE when SARVAM_API_KEY is missing in non-simulation mode', async () => {
    const router = new SarvamModelRouter({ apiKey: null, allowSimulation: false });
    const srv = await startTestServer(router);
    try {
      const res = await fetch(`${srv.baseUrl}/api/ai/token-factory/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner-a-token',
          'x-tenant-id': 'tenant-a',
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'menu' }] }),
      });
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.code, 'AI_PROVIDER_UNAVAILABLE');
    } finally {
      await srv.close();
    }
  });

  it('5. Allows authenticated /models discovery with 200', async () => {
    const router = new SarvamModelRouter({ apiKey: null, allowSimulation: false });
    const srv = await startTestServer(router);
    try {
      const res = await fetch(`${srv.baseUrl}/api/ai/token-factory/models`, {
        headers: { Authorization: 'Bearer staff-a-token' },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.ok(body.count > 0);
    } finally {
      await srv.close();
    }
  });
});
