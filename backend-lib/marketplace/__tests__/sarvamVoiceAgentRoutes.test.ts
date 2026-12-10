import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import http from 'node:http';
import { createHmac } from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import {
  buildInboundDeploymentRequest,
  buildSarvamWebhookRegistrationRequest,
  DEFAULT_SARVAM_VOICE_CONFIG,
  registerSarvamVoiceAgentRoutes,
  verifySarvamWebhookSignature,
} from '../sarvamVoiceAgentRoutes.js';
import { buildProvisioningPreview, parseProvisioningArgs } from '../../../scripts/provision-sarvam-voice-agent.js';
import { createCorsMiddleware } from '../../shared/corsPolicy.js';
import { shouldBypassTenantValidation } from '../../shared/tenantBypassPolicy.js';

function createMockDb() {
  const store = new Map<string, Record<string, unknown>>();
  return {
    store,
    db: {
      collection: (name: string) => ({
        doc: (id: string) => {
          const key = `${name}/${id}`;
          return {
            get: async () => ({
              exists: store.has(key),
              id,
              data: () => store.get(key),
            }),
            create: async (data: Record<string, unknown>) => {
              if (store.has(key)) {
                const err: any = new Error('6 ALREADY_EXISTS');
                err.code = 6;
                throw err;
              }
              store.set(key, data);
            },
            set: async (data: Record<string, unknown>) => {
              store.set(key, data);
            },
            update: async (data: Record<string, unknown>) => {
              if (!store.has(key)) throw new Error('NOT_FOUND');
              const existing = store.get(key) || {};
              store.set(key, { ...existing, ...data });
            },
          };
        },
      }),
    } as any,
  };
}

function signPayload(secret: string, timestamp: string, rawBody: string): string {
  const hex = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `sha256=${hex}`;
}

async function startServer(options?: {
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  allowSuperadmin?: boolean;
}) {
  const { store, db } = createMockDb();
  const app = express();
  app.use(createCorsMiddleware());
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );

  const requireSuperadmin = (req: any, res: any, next: any) => {
    if (options?.allowSuperadmin && req.header('authorization') === 'Bearer super-token') {
      req.user = { uid: 'super_1', email: 'founder@bhojanos.com' };
      return next();
    }
    if (!req.header('authorization')) return res.status(401).json({ error: 'Unauthorized' });
    return res.status(403).json({ error: 'Forbidden' });
  };

  registerSarvamVoiceAgentRoutes(app, db, {
    config: {
      ...DEFAULT_SARVAM_VOICE_CONFIG,
      apiKey: 'srv_test_secret_key_xyz',
      webhookSigningSecret: 'whsec_test_secret_123',
      webhookId: 'wh_bhojanos_001',
      outboundWebhookToken: 'out_tok_synthetic_test_only',
      outboundWebhookBaseUrl: 'https://manaintibojanam-backend.onrender.com',
    },
    fieldValue: FieldValue,
    requireSuperadmin,
    fetchFn: options?.fetchFn,
    nowMs: options?.nowMs,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    store,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => server.close(),
  };
}

describe('Sarvam Voice Agents Integration (Proxy, Inbound, Outbound, Signed Webhooks)', () => {
  it('bypasses global tenant validation only for allowlisted Sarvam app-runtime GET and signed webhook POST', () => {
    assert.equal(
      shouldBypassTenantValidation(
        `/api/public/sarvam/app-runtime/orgs/${DEFAULT_SARVAM_VOICE_CONFIG.orgId}/workspaces/${DEFAULT_SARVAM_VOICE_CONFIG.workspaceId}/apps/${DEFAULT_SARVAM_VOICE_CONFIG.agentId}/url`,
        'GET',
      ),
      true,
    );
    assert.equal(shouldBypassTenantValidation('/api/public/sarvam/voice-agent-webhook', 'POST'), true);
    assert.equal(shouldBypassTenantValidation('/api/public/sarvam/voice-agent-webhook', 'GET'), false);
  });

  it('proxies allowlisted Web SDK signed-URL request with server-side X-API-Key and blocks arbitrary org/app IDs', async () => {
    let seenUrl = '';
    let seenApiKey = '';
    const mockFetch: typeof fetch = async (input, init) => {
      seenUrl = String(input);
      seenApiKey = String((init?.headers as Record<string, string>)?.['X-API-Key'] || '');
      return new Response(
        JSON.stringify({ signed_url: 'wss://apps.sarvam.ai/ws?sig=abc', reference_id: 'ref_1' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const { baseUrl, close } = await startServer({ fetchFn: mockFetch });
    try {
      const okRes = await fetch(
        `${baseUrl}/api/public/sarvam/app-runtime/orgs/${DEFAULT_SARVAM_VOICE_CONFIG.orgId}/workspaces/${DEFAULT_SARVAM_VOICE_CONFIG.workspaceId}/apps/${DEFAULT_SARVAM_VOICE_CONFIG.agentId}/url?interaction_type=call&version=1`,
      );
      assert.equal(okRes.status, 200);
      const okBody = await okRes.json();
      assert.equal(okBody.signed_url, 'wss://apps.sarvam.ai/ws?sig=abc');
      assert.equal(seenApiKey, 'srv_test_secret_key_xyz');
      assert.match(seenUrl, /https:\/\/apps\.sarvam\.ai\/api\/app-runtime\/orgs\//);

      const blocked = await fetch(
        `${baseUrl}/api/public/sarvam/app-runtime/orgs/other-org/workspaces/${DEFAULT_SARVAM_VOICE_CONFIG.workspaceId}/apps/${DEFAULT_SARVAM_VOICE_CONFIG.agentId}/url`,
      );
      assert.equal(blocked.status, 403);
    } finally {
      close();
    }
  });

  it('locks configured connection ID to the exact dashboard-confirmed literal', () => {
    const configuredConnectionId = DEFAULT_SARVAM_VOICE_CONFIG.connectionId;
    assert.equal(configuredConnectionId, 'c0fb5950-67-4d7b6942-3421');
    assert.equal(DEFAULT_SARVAM_VOICE_CONFIG.agentPhoneNumber, '+918064271788');
  });

  it('constructs exact inbound deployment and webhook previews in dry-run mode without calling live APIs', () => {
    const args = parseProvisioningArgs(['--dry-run', '--step=deployment']);
    assert.equal(args.execute, false);
    assert.equal(args.step, 'deployment');
    const preview = buildProvisioningPreview(args) as any;
    assert.equal(preview.mode, 'DRY_RUN');
    assert.equal(preview.validation.valid, true);
    assert.equal(preview.validation.checks.nameWithin50Chars, true);
    assert.equal(preview.validation.checks.descriptionWithin150Chars, true);
    assert.equal(preview.validation.checks.appVersionIsInteger, true);
    assert.equal(preview.validation.checks.connectionIdExactMatch, true);
    assert.equal(preview.validation.checks.phoneNumberExactMatch, true);
    assert.equal(preview.validation.checks.phoneNumberIsE164, true);
    assert.equal(preview.validation.checks.inboundConfigOmitted, true);
    assert.equal(preview.validation.checks.webhookConfigOmitted, true);
    assert.equal(preview.schemaDiscrepancy.resolved, false);

    const deploy = buildInboundDeploymentRequest({
      ...DEFAULT_SARVAM_VOICE_CONFIG,
      webhookId: '',
    });
    assert.equal(
      deploy.endpoint,
      'https://apps.sarvam.ai/api/app-authoring/v1/orgs/01a08039-1e39-7463-9122-ce4e92095a08/workspaces/01a08039-1e41-7470-8f4d-7b91353c80a0/deployments',
    );
    assert.equal(deploy.body.name, 'BhojanOS-Inbound-Sales');
    assert.equal(deploy.body.description, 'BhojanOS 24/7 Sales and Onboarding.');
    assert.equal(deploy.body.app_id, 'BhojanOS-Sa-192e1674-7679');
    assert.equal(deploy.body.app_version, 1);
    assert.deepEqual(deploy.body.connection_configs, [
      { connection_id: 'c0fb5950-67-4d7b6942-3421', phone_numbers: ['+918064271788'] },
    ]);
    assert.equal(deploy.body.inbound_config, undefined);
    assert.equal(deploy.body.webhook_config, undefined);

    const wh = buildSarvamWebhookRegistrationRequest(DEFAULT_SARVAM_VOICE_CONFIG);
    assert.equal(
      wh.endpoint,
      'https://apps.sarvam.ai/api/scheduling/v1/orgs/01a08039-1e39-7463-9122-ce4e92095a08/workspaces/01a08039-1e41-7470-8f4d-7b91353c80a0/webhooks',
    );
    assert.equal(
      wh.body.url,
      'https://manaintibojanam-backend.onrender.com/api/public/sarvam/voice-agent-webhook',
    );
  });

  it('enforces raw-body HMAC-SHA256 verification and 5-minute replay window on webhook', () => {
    const secret = 'whsec_test_secret_123';
    const raw = JSON.stringify({ interaction_id: 'int_1' });
    const nowMs = 1_700_000_000_000;
    const validTs = String(Math.floor(nowMs / 1000));
    const validSig = signPayload(secret, validTs, raw);

    assert.equal(
      verifySarvamWebhookSignature({
        rawBody: Buffer.from(raw, 'utf8'),
        timestampHeader: validTs,
        signatureHeader: validSig,
        secret,
        nowMs,
      }).valid,
      true,
    );

    assert.equal(
      verifySarvamWebhookSignature({
        rawBody: Buffer.from(raw + ' ', 'utf8'),
        timestampHeader: validTs,
        signatureHeader: validSig,
        secret,
        nowMs,
      }).valid,
      false,
    );

    const expiredTs = String(Math.floor((nowMs - 400_000) / 1000));
    assert.equal(
      verifySarvamWebhookSignature({
        rawBody: Buffer.from(raw, 'utf8'),
        timestampHeader: expiredTs,
        signatureHeader: signPayload(secret, expiredTs, raw),
        secret,
        nowMs,
      }).reason,
      'TIMESTAMP_EXPIRED',
    );
  });

  it('handles signed inbound webhook lead creation, duplicate interaction_id idempotency, consent rejection, and failed calls', async () => {
    const fixedNow = 1_700_000_000_000;
    const ts = String(Math.floor(fixedNow / 1000));
    const secret = 'whsec_test_secret_123';
    const { store, baseUrl, close } = await startServer({ nowMs: () => fixedNow });

    try {
      // 1. Valid inbound consented call
      const inboundBody = JSON.stringify({
        app_id: DEFAULT_SARVAM_VOICE_CONFIG.agentId,
        app_version: 1,
        deployment_id: 'dep_001',
        interaction_id: 'sarvam_inb_101',
        user_phone_number: '+919876543210',
        agent_phone_number: '+918064271788',
        duration: 94,
        interaction_transcript: [{ speaker: 'user', text: 'Yes please call me' }],
        final_agent_variables: {
          customer_name: 'Karthik Rao',
          business_name: 'Karthik Tiffins',
          business_type: 'restaurant',
          city: 'Hyderabad',
          outlet_count: 2,
          current_pos: 'Manual',
          primary_pain_point: 'Manual billing',
          interested_features: 'POS, KDS',
          mobile_number: '9876543210',
          contact_preference: 'WHATSAPP',
          contact_consent: 'GRANTED',
          preferred_contact_time: 'Tomorrow 10 AM',
          lead_temperature: 'HOT',
          lead_summary: 'Wants demo for 2 outlets.',
        },
      });
      const r1 = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sarvam-Timestamp': ts,
          'Sarvam-Signature': signPayload(secret, ts, inboundBody),
        },
        body: inboundBody,
      });
      assert.equal(r1.status, 201);
      const b1 = await r1.json();
      assert.equal(b1.success, true);
      const saved = store.get(`salesPipeline/${b1.leadId}`);
      assert.ok(saved);
      assert.equal(saved.deploymentId, 'dep_001');
      assert.equal(saved.channel, 'inbound_telephone');
      assert.equal(saved.callDuration, 94);

      // 2. Duplicate interaction_id is idempotent (no duplicate doc created)
      const rDup = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sarvam-Timestamp': ts,
          'Sarvam-Signature': signPayload(secret, ts, inboundBody),
        },
        body: inboundBody,
      });
      assert.equal(rDup.status, 200);
      const bDup = await rDup.json();
      assert.equal(bDup.duplicate, true);
      assert.equal(bDup.leadId, b1.leadId);

      // 3. Declined consent does NOT create a lead
      const declinedBody = JSON.stringify({
        deployment_id: 'dep_001',
        interaction_id: 'sarvam_inb_declined',
        user_phone_number: '+919876543210',
        final_agent_variables: {
          customer_name: 'No Lead',
          business_name: 'Cafe',
          contact_consent: 'DECLINED',
        },
      });
      const rDeclined = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sarvam-Timestamp': ts,
          'Sarvam-Signature': signPayload(secret, ts, declinedBody),
        },
        body: declinedBody,
      });
      assert.equal(rDeclined.status, 200);
      assert.equal((await rDeclined.json()).skipped, true);

      // 4. Failed/unanswered call records outcome without creating a lead
      const failedBody = JSON.stringify({
        attempt_id: 'att_fail_99',
        status: 'NO_ANSWER',
        failure_reason: 'User did not pick up',
        duration: 0,
      });
      const rFailed = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sarvam-Timestamp': ts,
          'Sarvam-Signature': signPayload(secret, ts, failedBody),
        },
        body: failedBody,
      });
      assert.equal(rFailed.status, 200);
      const bFailed = await rFailed.json();
      assert.equal(bFailed.leadCreated, false);
      assert.equal(bFailed.callOutcomeRecorded, true);
    } finally {
      close();
    }
  });

  it('protects outbound callbacks with Super Admin auth, consent check, Firestore-only phone, and attempt_id persistence', async () => {
    let outboundPayloadSeen: any = null;
    const mockFetch: typeof fetch = async (_input, init) => {
      outboundPayloadSeen = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ attempt_id: 'att_live_mock_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const fixedNow = 1_700_000_000_000;
    const { store, baseUrl, close } = await startServer({
      allowSuperadmin: true,
      fetchFn: mockFetch,
      nowMs: () => fixedNow,
    });

    try {
      store.set('salesPipeline/lead_consented', {
        leadId: 'lead_consented',
        mobileNumber: '+919848012345',
        status: 'NEW',
        contactConsent: 'GRANTED',
        automatedVoiceCallConsent: 'GRANTED',
        consent: { status: 'GRANTED' },
      });
      store.set('salesPipeline/lead_generic_only', {
        leadId: 'lead_generic_only',
        mobileNumber: '+919848012347',
        status: 'NEW',
        contactConsent: 'GRANTED',
        automatedVoiceCallConsent: 'NOT_ASKED',
        consent: { status: 'GRANTED' },
      });
      store.set('salesPipeline/lead_declined', {
        leadId: 'lead_declined',
        mobileNumber: '+919848012346',
        status: 'NEW',
        contactConsent: 'DECLINED',
        consent: { status: 'DECLINED' },
      });

      const unauth = await fetch(`${baseUrl}/api/platform/leads/lead_consented/outbound-call`, {
        method: 'POST',
      });
      assert.equal(unauth.status, 401);

      const nonSuper = await fetch(`${baseUrl}/api/platform/leads/lead_consented/outbound-call`, {
        method: 'POST',
        headers: { Authorization: 'Bearer regular-user' },
      });
      assert.equal(nonSuper.status, 403);

      const noConsent = await fetch(`${baseUrl}/api/platform/leads/lead_declined/outbound-call`, {
        method: 'POST',
        headers: { Authorization: 'Bearer super-token' },
      });
      assert.equal(noConsent.status, 400);

      const genericOnly = await fetch(`${baseUrl}/api/platform/leads/lead_generic_only/outbound-call`, {
        method: 'POST',
        headers: { Authorization: 'Bearer super-token' },
      });
      assert.equal(genericOnly.status, 400);

      // Even if body attempts to spoof phone number, backend uses Firestore number
      const ok = await fetch(`${baseUrl}/api/platform/leads/lead_consented/outbound-call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer super-token',
        },
        body: JSON.stringify({ user_phone_number: '+911111111111' }),
      });
      assert.equal(ok.status, 200);
      const okBody = await ok.json();
      assert.equal(okBody.attemptId, 'att_live_mock_1');
      assert.equal(outboundPayloadSeen.user_config.user_phone_number, '+919848012345');
      assert.equal(
        outboundPayloadSeen.app_config.connection_config.agent_phone_number,
        '+918064271788',
      );
      assert.equal(
        outboundPayloadSeen.app_config.connection_config.connection_id,
        'c0fb5950-67-4d7b6942-3421',
      );
      assert.equal(
        outboundPayloadSeen.webhook_config.url,
        'https://manaintibojanam-backend.onrender.com/api/public/sarvam/voice-agent-outbound-webhook/out_tok_synthetic_test_only',
      );
      assert.equal(outboundPayloadSeen.webhook_config.webhook_id, undefined);
      assert.deepEqual(outboundPayloadSeen.webhook_config.metadata, {
        source: 'bhojanos',
        channel: 'outbound',
        leadId: 'lead_consented',
      });

      // Duplicate rapid call rejected (409)
      const dupCall = await fetch(`${baseUrl}/api/platform/leads/lead_consented/outbound-call`, {
        method: 'POST',
        headers: { Authorization: 'Bearer super-token' },
      });
      assert.equal(dupCall.status, 409);

      // Outbound completion webhook updates callbackHistory & callStatus
      const ts = String(Math.floor(fixedNow / 1000));
      const outWebhookBody = JSON.stringify({
        attempt_id: 'att_live_mock_1',
        status: 'COMPLETED',
        duration: 62,
        interaction_id: 'int_out_555',
        webhook_config: {
          webhook_id: 'wh_bhojanos_001',
          metadata: { source: 'bhojanos', channel: 'outbound', leadId: 'lead_consented' },
        },
      });
      const whRes = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sarvam-Timestamp': ts,
          'Sarvam-Signature': signPayload('whsec_test_secret_123', ts, outWebhookBody),
        },
        body: outWebhookBody,
      });
      assert.equal(whRes.status, 200);
      const updatedLead = store.get('salesPipeline/lead_consented');
      assert.equal(updatedLead?.callStatus, 'COMPLETED');
      assert.equal(updatedLead?.callDuration, 62);
      assert.equal((updatedLead?.callbackHistory as any[])?.length, 2);
    } finally {
      close();
    }
  });

  it('registers POST /api/public/sarvam/voice-agent-webhook in Express and rejects unsigned POST with 401 (never 404)', async () => {
    const { baseUrl, close } = await startServer();
    try {
      const unsignedRes = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interaction_id: 'unsigned_probe' }),
      });
      assert.notEqual(unsignedRes.status, 404);
      assert.equal(unsignedRes.status, 401);
      const body = await unsignedRes.json();
      assert.equal(body.success, false);
      assert.equal(body.reason, 'MISSING_TIMESTAMP');
    } finally {
      close();
    }
  });

  it('includes /api/public/sarvam/voice-agent-webhook and tenant bypass in built dist-server/server.cjs', () => {
    const bundlePath = path.resolve(process.cwd(), 'dist-server', 'server.cjs');
    assert.equal(fs.existsSync(bundlePath), true, 'dist-server/server.cjs must exist');
    const bundle = fs.readFileSync(bundlePath, 'utf8');
    assert.match(bundle, /\.post\(["']\/api\/public\/sarvam\/voice-agent-webhook["']/);
    assert.match(bundle, /\/api\/public\/sarvam\/voice-agent-webhook/);
    assert.match(bundle, /\/api\/public\/sarvam\/app-runtime\//);
    assert.match(bundle, /\/api\/platform\/leads\/:leadId\/outbound-call/);
  });

  it('handles CORS preflight for www.bhojanos.com and bhojanos.com without permitting x-api-key and rejects disallowed origins', async () => {
    let seenUpstreamKey = '';
    const mockFetch: typeof fetch = async (_input, init) => {
      seenUpstreamKey = String((init?.headers as Record<string, string>)?.['X-API-Key'] || '');
      return new Response(
        JSON.stringify({ signed_url: 'wss://apps.sarvam.ai/ws?sig=cors', reference_id: 'ref_cors' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const { baseUrl, close } = await startServer({ fetchFn: mockFetch });
    const proxyPath = `/api/public/sarvam/app-runtime/orgs/${DEFAULT_SARVAM_VOICE_CONFIG.orgId}/workspaces/${DEFAULT_SARVAM_VOICE_CONFIG.workspaceId}/apps/${DEFAULT_SARVAM_VOICE_CONFIG.agentId}/url?interaction_type=call&version=1`;
    try {
      for (const origin of ['https://www.bhojanos.com', 'https://bhojanos.com']) {
        const optRes = await fetch(`${baseUrl}${proxyPath}`, {
          method: 'OPTIONS',
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': 'GET',
          },
        });
        assert.equal(optRes.status, 204);
        assert.equal(optRes.headers.get('access-control-allow-origin'), origin);
        assert.match(optRes.headers.get('vary') || '', /Origin/i);
        const allowedHeaders = (optRes.headers.get('access-control-allow-headers') || '').toLowerCase();
        assert.equal(allowedHeaders.includes('x-api-key'), false);

        const getRes = await fetch(`${baseUrl}${proxyPath}`, {
          method: 'GET',
          headers: { Origin: origin },
        });
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get('access-control-allow-origin'), origin);
        assert.equal(seenUpstreamKey, 'srv_test_secret_key_xyz');
      }

      const evilRes = await fetch(`${baseUrl}${proxyPath}`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example.com',
          'Access-Control-Request-Method': 'GET',
        },
      });
      assert.equal(evilRes.headers.get('access-control-allow-origin'), null);
    } finally {
      close();
    }
  });

  it('normalizes Sarvam 422 structured error payloads and handles token-authenticated outbound callbacks idempotently', async () => {
    assert.equal(
      shouldBypassTenantValidation(
        '/api/public/sarvam/voice-agent-outbound-webhook/out_tok_synthetic_test_only',
        'POST',
      ),
      true,
    );
    assert.equal(
      shouldBypassTenantValidation(
        '/api/public/sarvam/voice-agent-outbound-webhook/out_tok_synthetic_test_only',
        'GET',
      ),
      false,
    );

    const mock422Fetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            message: '(422) Invalid Parameter',
            code: 'INVALID_PARAMETER',
            data: { details: 'webhook_config.url: Field required' },
          },
        }),
        { status: 422, headers: { 'Content-Type': 'application/json' } },
      );

    const { store, baseUrl, close } = await startServer({
      allowSuperadmin: true,
      fetchFn: mock422Fetch,
    });

    try {
      store.set('salesPipeline/lead_422', {
        leadId: 'lead_422',
        mobileNumber: '+919848012399',
        status: 'NEW',
        contactConsent: 'GRANTED',
        automatedVoiceCallConsent: 'GRANTED',
        consent: { status: 'GRANTED' },
      });

      const r422 = await fetch(`${baseUrl}/api/platform/leads/lead_422/outbound-call`, {
        method: 'POST',
        headers: { Authorization: 'Bearer super-token' },
      });
      assert.equal(r422.status, 422);
      const b422 = await r422.json();
      assert.equal(typeof b422.error, 'string');
      assert.match(b422.error, /\(422\) Invalid Parameter/);
      assert.match(b422.error, /webhook_config\.url: Field required/);
      assert.equal(b422.details, 'webhook_config.url: Field required');
      assert.equal(b422.code, 'INVALID_PARAMETER');

      // Invalid token rejected with 401
      const badTok = await fetch(
        `${baseUrl}/api/public/sarvam/voice-agent-outbound-webhook/wrong_token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            attempt_id: 'att_1',
            status: 'connected',
            webhook_config: { metadata: { leadId: 'lead_422' } },
          }),
        },
      );
      assert.equal(badTok.status, 401);

      // Missing token route returns 404 (not matched)
      const missingTok = await fetch(
        `${baseUrl}/api/public/sarvam/voice-agent-outbound-webhook/`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ attempt_id: 'att_1' }),
        },
      );
      assert.notEqual(missingTok.status, 200);

      // Unknown leadId never creates a new lead (returns 404)
      const unknownLead = await fetch(
        `${baseUrl}/api/public/sarvam/voice-agent-outbound-webhook/out_tok_synthetic_test_only`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            attempt_id: 'att_unknown',
            status: 'connected',
            webhook_config: { metadata: { leadId: 'does_not_exist' } },
          }),
        },
      );
      assert.equal(unknownLead.status, 404);
      assert.equal(store.has('salesPipeline/does_not_exist'), false);

      // Test connected, no_answer, busy, failed statuses + attempt_id idempotency
      for (const [idx, [rawStatus, expectedStatus]] of (
        [
          ['connected', 'CONNECTED'],
          ['no_answer', 'NO_ANSWER'],
          ['busy', 'BUSY'],
          ['failed', 'FAILED'],
        ] as const
      ).entries()) {
        const attemptId = `att_status_${idx}`;
        const cbRes = await fetch(
          `${baseUrl}/api/public/sarvam/voice-agent-outbound-webhook/out_tok_synthetic_test_only`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              attempt_id: attemptId,
              status: rawStatus,
              duration: idx * 10,
              interaction_id: `int_${attemptId}`,
              failure_reason: rawStatus === 'failed' ? 'Carrier busy' : undefined,
              webhook_config: { metadata: { source: 'bhojanos', channel: 'outbound', leadId: 'lead_422' } },
            }),
          },
        );
        assert.equal(cbRes.status, 200);
        const cbBody = await cbRes.json();
        assert.equal(cbBody.callStatus, expectedStatus);
      }

      // Duplicate attempt_id delivery does not append duplicate callbackHistory entry
      const dupCb = await fetch(
        `${baseUrl}/api/public/sarvam/voice-agent-outbound-webhook/out_tok_synthetic_test_only`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            attempt_id: 'att_status_0',
            status: 'connected',
            webhook_config: { metadata: { leadId: 'lead_422' } },
          }),
        },
      );
      assert.equal(dupCb.status, 200);
      assert.equal((await dupCb.json()).duplicate, true);
      const savedLead = store.get('salesPipeline/lead_422');
      assert.equal((savedLead?.callbackHistory as any[]).length, 4);
    } finally {
      close();
    }
  });
});
