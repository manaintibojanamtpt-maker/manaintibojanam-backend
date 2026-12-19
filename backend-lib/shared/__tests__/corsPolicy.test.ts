import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  DEFAULT_CORS_ALLOWED_ORIGINS,
  createCorsMiddleware,
  createCorsOptions,
  isCorsOriginAllowed,
  resolveCorsAllowedOrigins,
} from '../corsPolicy.js';
import { registerOpsRoutes } from '../../observability/registerOpsRoutes.js';

describe('corsPolicy', () => {
  it('includes OrderBhojan and BhojanOS production origins by default', () => {
    assert.ok(DEFAULT_CORS_ALLOWED_ORIGINS.includes('https://orderbhojan.web.app'));
    assert.ok(DEFAULT_CORS_ALLOWED_ORIGINS.includes('https://www.bhojanos.com'));
  });

  it('allows localhost dev origins', () => {
    assert.ok(isCorsOriginAllowed('http://localhost:5174', [...DEFAULT_CORS_ALLOWED_ORIGINS]));
  });

  it('allows Capacitor native WebView origins', () => {
    assert.ok(isCorsOriginAllowed('https://localhost', [...DEFAULT_CORS_ALLOWED_ORIGINS]));
    assert.ok(isCorsOriginAllowed('capacitor://localhost', [...DEFAULT_CORS_ALLOWED_ORIGINS]));
  });

  it('rejects unknown browser origins', () => {
    assert.equal(isCorsOriginAllowed('https://evil.example', [...DEFAULT_CORS_ALLOWED_ORIGINS]), false);
  });

  it('allows requests without an Origin header', () => {
    assert.equal(isCorsOriginAllowed(undefined, [...DEFAULT_CORS_ALLOWED_ORIGINS]), true);
  });

  it('reads CORS_ALLOWED_ORIGINS from env when set', () => {
    const previous = process.env.CORS_ALLOWED_ORIGINS;
    process.env.CORS_ALLOWED_ORIGINS = 'https://custom.example, https://orderbhojan.web.app';
    try {
      assert.deepEqual(resolveCorsAllowedOrigins(), [
        'https://custom.example',
        'https://orderbhojan.web.app',
        'https://localhost',
        'http://localhost',
        'capacitor://localhost',
      ]);
    } finally {
      if (previous === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
      else process.env.CORS_ALLOWED_ORIGINS = previous;
    }
  });

  it('builds cors options that accept OrderBhojan origin', () => {
    const options = createCorsOptions([...DEFAULT_CORS_ALLOWED_ORIGINS]);
    assert.equal(typeof options.origin, 'function');
    let allowed = false;
    (options.origin as Function)('https://orderbhojan.web.app', (_err: Error | null, ok?: boolean) => {
      allowed = ok === true;
    });
    assert.equal(allowed, true);
  });

  it('allows Cache-Control and Pragma for live storefront cache busting', () => {
    const options = createCorsOptions([...DEFAULT_CORS_ALLOWED_ORIGINS]);
    assert.ok(options.allowedHeaders?.includes('Cache-Control'));
    assert.ok(options.allowedHeaders?.includes('Pragma'));
  });

  it('allows x-ai-canary-key for OrderBhojan AI canary cohort headers', () => {
    const options = createCorsOptions([...DEFAULT_CORS_ALLOWED_ORIGINS]);
    assert.ok(options.allowedHeaders?.includes('x-ai-canary-key'));
  });

  it('permits traceparent, X-Bhojan-App, and exposed trace headers for approved origins', () => {
    const options = createCorsOptions([...DEFAULT_CORS_ALLOWED_ORIGINS]);
    const allowed = (options.allowedHeaders as string[]) ?? [];
    const exposed = (options.exposedHeaders as string[]) ?? [];
    assert.ok(allowed.includes('traceparent'));
    assert.ok(allowed.includes('X-Bhojan-App'));
    assert.ok(allowed.includes('X-Correlation-ID'));
    assert.ok(exposed.includes('traceparent'));
    assert.ok(exposed.includes('X-Trace-ID'));
    assert.ok(exposed.includes('X-Correlation-ID'));
  });

  it('handles OPTIONS preflight before auth and preserves 401/403/200 on telemetry routes', async () => {
    const app = express();
    app.use(createCorsMiddleware([...DEFAULT_CORS_ALLOWED_ORIGINS]));

    const requireSuperadmin = (req: any, res: any, next: () => void) => {
      if (req.headers.authorization === 'Bearer owner-token') {
        return res.status(403).json({ success: false, error: 'Forbidden' });
      }
      if (req.headers.authorization !== 'Bearer superadmin-token') {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      req.user = { uid: 'sa-1', email: 'ops@bhojanos.com' };
      next();
    };
    registerOpsRoutes(app, () => undefined, requireSuperadmin);

    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      for (const origin of ['https://www.bhojanos.com', 'https://orderbhojan.web.app']) {
        const pre = await fetch(`${base}/api/ops/telemetry/traces`, {
          method: 'OPTIONS',
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'authorization,traceparent,x-bhojan-app,x-correlation-id',
          },
        });
        assert.equal(pre.status, 204);
        assert.equal(pre.headers.get('access-control-allow-origin'), origin);
        assert.ok((pre.headers.get('access-control-allow-headers') || '').toLowerCase().includes('traceparent'));
        assert.ok((pre.headers.get('access-control-allow-headers') || '').toLowerCase().includes('authorization'));
        assert.ok((pre.headers.get('vary') || '').includes('Origin'));
      }

      const evilPre = await fetch(`${base}/api/ops/telemetry/traces`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'traceparent',
        },
      });
      assert.equal(evilPre.headers.get('access-control-allow-origin'), null);

      const unauth = await fetch(`${base}/api/ops/telemetry/traces`, {
        headers: { Origin: 'https://www.bhojanos.com' },
      });
      assert.equal(unauth.status, 401);
      assert.equal(unauth.headers.get('access-control-allow-origin'), 'https://www.bhojanos.com');

      const owner = await fetch(`${base}/api/ops/telemetry/traces`, {
        headers: { Origin: 'https://www.bhojanos.com', Authorization: 'Bearer owner-token' },
      });
      assert.equal(owner.status, 403);

      const superadmin = await fetch(`${base}/api/ops/telemetry/traces`, {
        headers: { Origin: 'https://www.bhojanos.com', Authorization: 'Bearer superadmin-token' },
      });
      assert.equal(superadmin.status, 200);
      assert.equal(superadmin.headers.get('access-control-allow-origin'), 'https://www.bhojanos.com');
    } finally {
      server.close();
    }
  });
});
