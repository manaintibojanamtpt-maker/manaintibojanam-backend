import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import http from 'node:http';
import { createLiveKitTokenRoute } from '../livekitTokenRoute.js';

describe('Hotfix DEF-01 & DEF-02: LiveKit Server Registration & Node Firebase Compatibility', () => {
  it('DEF-01: server.ts imports and mounts createLiveKitTokenRoute exactly once on /api/voice', () => {
    const serverSrc = readFileSync(resolve(process.cwd(), 'server.ts'), 'utf8');
    const mountMatches = serverSrc.match(/createLiveKitTokenRoute\s*\(/g) || [];
    assert.equal(mountMatches.length, 1, 'createLiveKitTokenRoute must be mounted exactly once in server.ts');
    assert.ok(serverSrc.includes("app.use('/api/voice', createLiveKitTokenRoute("));
  });

  it('DEF-01: isolated local server serves /api/voice/livekit/health (no secrets) and enforces auth on /api/voice/livekit/token', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/voice',
      createLiveKitTokenRoute({
        verifyFirebaseToken: (req: any, res: any, next: any) => {
          if (req.headers.authorization === 'Bearer valid-owner') {
            req.user = { uid: 'owner-1', tenantId: 'tenant-a' };
            return next();
          }
          return res.status(401).json({ success: false, error: 'Unauthorized' });
        },
        resolveTenant: async (id: string) =>
          id === 'tenant-a' ? { exists: true, tenantId: 'tenant-a', status: 'active' } : { exists: false },
        getEnv: () =>
          ({
            LIVEKIT_URL: 'wss://test-hotfix.livekit.cloud',
            LIVEKIT_API_KEY: 'API_test_hotfix_key',
            LIVEKIT_API_SECRET: 'test_hotfix_secret_very_long_32_bytes!',
          }) as NodeJS.ProcessEnv,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      const healthRes = await fetch(`${base}/api/voice/livekit/health`);
      assert.equal(healthRes.status, 200);
      const healthText = await healthRes.text();
      assert.ok(!healthText.includes('API_test_hotfix_key'));
      assert.ok(!healthText.includes('test_hotfix_secret'));

      const unauthRes = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantId: 'tenant-a' }),
      });
      assert.equal(unauthRes.status, 401);

      const authRes = await fetch(`${base}/api/voice/livekit/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-owner' },
        body: JSON.stringify({ tenantId: 'tenant-a' }),
      });
      assert.equal(authRes.status, 200);
      const authBody = await authRes.json();
      assert.equal(authBody.success, true);
      assert.ok(typeof authBody.token === 'string' && authBody.token.length > 20);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('DEF-02: src/firebase.ts imports cleanly under bare Node without import.meta.env crash', async () => {
    const mod = await import('../../../src/firebase.js');
    assert.ok(mod.app, 'Firebase app should initialize cleanly in bare Node');
    assert.ok(mod.auth, 'Firebase auth should initialize cleanly in bare Node');
  });
});
