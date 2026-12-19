import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  formatTraceparent,
  generateSpanId,
  generateTraceId,
  normalizeRoutePath,
  parseTraceparent,
  redactSensitiveText,
} from '../traceContext.js';
import { TelemetryCollector, sharedTelemetryCollector } from '../apiMetricsCollector.js';
import { registerOpsRoutes } from '../registerOpsRoutes.js';

test('W3C traceparent parsing, formatting, and validation', () => {
  const traceId = generateTraceId();
  const spanId = generateSpanId();
  const header = formatTraceparent(traceId, spanId, true);

  const parsed = parseTraceparent(header);
  assert.ok(parsed);
  assert.equal(parsed.traceId, traceId);
  assert.equal(parsed.parentSpanId, spanId);
  assert.equal(parsed.traceFlags, '01');

  assert.equal(parseTraceparent('00-00000000000000000000000000000000-1234567890abcdef-01'), null);
  assert.equal(parseTraceparent('invalid-header'), null);
});

test('PII redaction and low-cardinality route normalization', () => {
  const raw = 'Bearer secretToken123 email test@example.com phone +919876543210';
  const redacted = redactSensitiveText(raw);
  assert.ok(!redacted.includes('secretToken123'));
  assert.ok(!redacted.includes('test@example.com'));
  assert.ok(!redacted.includes('9876543210'));

  assert.equal(
    normalizeRoutePath('/api/orders/550e8400-e29b-41d4-a716-446655440000/items/42?foo=bar'),
    '/api/orders/:uuid/items/:num',
  );
});

test('TelemetryCollector computes real percentiles and isolates staging/test from production', () => {
  const collector = new TelemetryCollector();
  const empty = collector.getPerformanceSnapshot();
  assert.equal(empty.telemetryState, 'NO TELEMETRY AVAILABLE');
  assert.equal(empty.p50Ms, null);

  collector.recordSpan({
    traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    correlationId: 'corr-prod-1',
    service: 'bhojanos-backend',
    application: 'orderbhojan-pwa',
    environment: 'production',
    release: '1.0.0',
    name: 'POST /api/orders',
    kind: 'server',
    route: '/api/orders',
    method: 'POST',
    statusCode: 201,
    status: 'ok',
    startTimeMs: 1000,
    durationMs: 42.5,
  });

  collector.recordSpan({
    traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    correlationId: 'corr-stage-1',
    service: 'bhojanos-backend',
    application: 'staging-probe',
    environment: 'staging',
    release: '1.0.0',
    name: 'STAGING_PROBE',
    kind: 'server',
    route: '/api/ops/telemetry/staging-probe',
    method: 'POST',
    statusCode: 500,
    status: 'error',
    startTimeMs: 2000,
    durationMs: 15,
  });

  const prodOnly = collector.listRecentTraces({ includeTest: false });
  assert.equal(prodOnly.length, 1);
  assert.equal(prodOnly[0].traceId, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

  const withStaging = collector.listRecentTraces({ includeTest: true });
  assert.equal(withStaging.length, 2);

  const perf = collector.getPerformanceSnapshot();
  assert.equal(perf.telemetryState, 'AVAILABLE');
  assert.equal(perf.totalRequests, 1);
  assert.equal(perf.error5xxCount, 0);
  assert.equal(perf.p50Ms, 42.5);
  assert.equal(perf.p95Ms, 42.5);
});

test('registerOpsRoutes enforces superadmin auth and supports staging probe', async () => {
  sharedTelemetryCollector.reset();
  const app = express();
  app.use(express.json());

  const requireSuperadmin = (req: any, res: any, next: () => void) => {
    if (req.headers.authorization !== 'Bearer valid-superadmin-token') {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    req.user = { uid: 'sa-1', email: 'ops@bhojanos.com' };
    next();
  };

  registerOpsRoutes(app, () => undefined, requireSuperadmin);

  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;

  try {
    const unauth = await fetch(`http://127.0.0.1:${port}/api/ops/telemetry/performance`);
    assert.equal(unauth.status, 401);

    const probeRes = await fetch(`http://127.0.0.1:${port}/api/ops/telemetry/staging-probe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-superadmin-token',
      },
      body: JSON.stringify({ environment: 'staging', scenario: 'test_failure' }),
    });
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as { traceId: string };
    assert.ok(probeJson.traceId);

    // Production trace query must not include staging probe
    const prodTraces = await fetch(`http://127.0.0.1:${port}/api/ops/telemetry/traces`, {
      headers: { Authorization: 'Bearer valid-superadmin-token' },
    });
    const prodJson = (await prodTraces.json()) as { traces: unknown[]; telemetryState: string };
    assert.equal(prodJson.traces.length, 0);
    assert.equal(prodJson.telemetryState, 'NO TELEMETRY AVAILABLE');

    // Trace lookup with includeTest=1 retrieves the staging span
    const traceDetail = await fetch(
      `http://127.0.0.1:${port}/api/ops/telemetry/traces/${probeJson.traceId}?includeTest=1`,
      { headers: { Authorization: 'Bearer valid-superadmin-token' } },
    );
    const detailJson = (await traceDetail.json()) as { spanCount: number; spans: Array<{ environment: string }> };
    assert.equal(detailJson.spanCount, 1);
    assert.equal(detailJson.spans[0].environment, 'staging');
  } finally {
    server.close();
    sharedTelemetryCollector.reset();
  }
});
