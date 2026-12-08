import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createHmac } from 'crypto';
import { deleteApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';
import { createJsonRawBodyMiddleware } from '../../shared/jsonRawBodyMiddleware.js';
import { shouldBypassTenantValidation } from '../../shared/tenantBypassPolicy.js';
import {
  DEFAULT_SARVAM_VOICE_CONFIG,
  registerSarvamVoiceAgentRoutes,
} from '../sarvamVoiceAgentRoutes.js';

const FAKE_SIGNING_SECRET = 'whsec_synthetic_e2e_test_secret_only';
const TEST_PROJECT_ID = 'bhojanos-e2e-webhook-test';
const FIXED_NOW_MS = 1_733_650_000_000;

function assertEmulatorSafety(): void {
  const emulatorHost = (process.env.FIRESTORE_EMULATOR_HOST || '').trim();
  if (!emulatorHost) {
    throw new Error(
      'FAIL CLOSED: FIRESTORE_EMULATOR_HOST must be set. Refusing to run E2E webhook tests without Firestore Emulator.',
    );
  }
  const envProject = (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    TEST_PROJECT_ID
  ).trim();
  if (envProject === 'bhojanos-prod' || TEST_PROJECT_ID === 'bhojanos-prod') {
    throw new Error('FAIL CLOSED: Refusing to run E2E webhook tests against bhojanos-prod.');
  }
}

function signRawBody(secret: string, timestamp: string, rawBody: string): string {
  const hex = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `sha256=${hex}`;
}

describe('Sarvam Signed Webhook E2E (Production Raw-Body Middleware + Firestore Emulator)', () => {
  let firebaseApp: App;
  let db: Firestore;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    assertEmulatorSafety();

    const appName = `sarvam-e2e-${Date.now()}`;
    firebaseApp = initializeApp({ projectId: TEST_PROJECT_ID }, appName);
    db = getFirestore(firebaseApp);

    const app = express();
    // Exact production JSON raw-body middleware used by server.ts
    app.use(createJsonRawBodyMiddleware());
    // Production tenant-validation middleware pattern
    app.use((req, res, next) => {
      if (shouldBypassTenantValidation(req.path, req.method)) {
        return next();
      }
      return res.status(400).json({ error: 'Tenant validation required' });
    });

    registerSarvamVoiceAgentRoutes(app, db, {
      config: {
        ...DEFAULT_SARVAM_VOICE_CONFIG,
        apiKey: 'srv_synthetic_e2e_key',
        webhookSigningSecret: FAKE_SIGNING_SECRET,
        webhookId: 'wh_synthetic_e2e',
        outboundWebhookToken: 'out_e2e_tok_only',
      },
      fieldValue: FieldValue,
      nowMs: () => FIXED_NOW_MS,
    });

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    server?.close();
    if (firebaseApp && getApps().some((a) => a.name === firebaseApp.name)) {
      await deleteApp(firebaseApp);
    }
  });

  const validTs = String(Math.floor(FIXED_NOW_MS / 1000));

  it('rejects missing timestamp with 401', async () => {
    const raw = JSON.stringify({ interaction_id: 'e2e_missing_ts' });
    const res = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sarvam-Signature': signRawBody(FAKE_SIGNING_SECRET, validTs, raw),
      },
      body: raw,
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.reason, 'MISSING_TIMESTAMP');
  });

  it('rejects missing signature with 401', async () => {
    const raw = JSON.stringify({ interaction_id: 'e2e_missing_sig' });
    const res = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sarvam-Timestamp': validTs,
      },
      body: raw,
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.reason, 'MISSING_SIGNATURE');
  });

  it('rejects invalid signature with 401', async () => {
    const raw = JSON.stringify({ interaction_id: 'e2e_bad_sig' });
    const res = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sarvam-Timestamp': validTs,
        'Sarvam-Signature': 'sha256=' + '0'.repeat(64),
      },
      body: raw,
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.reason, 'SIGNATURE_MISMATCH');
  });

  it('rejects modified request body (including whitespace tampering) with 401', async () => {
    const originalRaw = '{"interaction_id":"e2e_tamper","status":"COMPLETED"}';
    const sigForOriginal = signRawBody(FAKE_SIGNING_SECRET, validTs, originalRaw);
    // Same JSON semantics, different whitespace bytes
    const modifiedRaw = '{ "interaction_id": "e2e_tamper", "status": "COMPLETED" }';

    const res = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sarvam-Timestamp': validTs,
        'Sarvam-Signature': sigForOriginal,
      },
      body: modifiedRaw,
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.reason, 'SIGNATURE_MISMATCH');
  });

  it('rejects expired timestamp (> 5 minutes) with 401', async () => {
    const expiredTs = String(Math.floor((FIXED_NOW_MS - 360_000) / 1000));
    const raw = JSON.stringify({ interaction_id: 'e2e_expired' });
    const res = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sarvam-Timestamp': expiredTs,
        'Sarvam-Signature': signRawBody(FAKE_SIGNING_SECRET, expiredTs, raw),
      },
      body: raw,
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.reason, 'TIMESTAMP_EXPIRED');
  });

  it('accepts valid signature with non-standard whitespace, persists inbound lead in Firestore Emulator, and handles duplicate interaction_id idempotently', async () => {
    const inboundId = `e2e_inb_${Date.now()}`;
    // Deliberately formatted with custom indentation and property ordering to prove raw bytes are verified
    const rawInbound = `{
  "interaction_id":   "${inboundId}",
  "deployment_id": "dep_e2e_001",
  "app_id": "${DEFAULT_SARVAM_VOICE_CONFIG.agentId}",
  "app_version": 1,
  "user_phone_number": "+919876543210",
  "agent_phone_number": "+918064271788",
  "duration": 112,
  "interaction_transcript": [
    { "speaker": "agent", "text": "Namaste! Welcome to BhojanOS." },
    { "speaker": "user", "text": "Yes, please arrange a demo." }
  ],
  "final_agent_variables": {
    "customer_name": "Vikram Desai",
    "business_name": "Desai Spice Kitchen",
    "business_type": "cloud_kitchen",
    "city": "Pune",
    "outlet_count": 2,
    "current_pos": "Manual",
    "primary_pain_point": "Order management",
    "interested_features": "KDS, Direct Ordering",
    "mobile_number": "9876543210",
    "contact_preference": "WHATSAPP",
    "contact_consent": "GRANTED",
    "preferred_contact_time": "Tomorrow 11 AM",
    "lead_temperature": "HOT",
    "lead_summary": "2-outlet cloud kitchen in Pune seeking demo."
  }
}`;

    const res1 = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sarvam-Timestamp': validTs,
        'Sarvam-Signature': signRawBody(FAKE_SIGNING_SECRET, validTs, rawInbound),
      },
      body: rawInbound,
    });
    assert.equal(res1.status, 201);
    const body1 = await res1.json();
    assert.equal(body1.success, true);
    assert.equal(body1.status, 'NEW');
    assert.ok(typeof body1.leadId === 'string');

    // Verify persisted document in Firestore Emulator
    const snap = await db.collection('salesPipeline').doc(body1.leadId).get();
    assert.equal(snap.exists, true);
    const docData = snap.data()!;
    assert.equal(docData.customerName, 'Vikram Desai');
    assert.equal(docData.businessName, 'Desai Spice Kitchen');
    assert.equal(docData.channel, 'inbound_telephone');
    assert.equal(docData.deploymentId, 'dep_e2e_001');
    assert.equal(docData.callDuration, 112);
    assert.equal(docData.interactionId, inboundId);
    assert.equal((docData.consent as any).status, 'GRANTED');
    assert.equal(docData.mobileVerificationStatus, 'UNVERIFIED');

    // Duplicate interaction_id is handled idempotently (no duplicate doc created)
    const resDup = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sarvam-Timestamp': validTs,
        'Sarvam-Signature': signRawBody(FAKE_SIGNING_SECRET, validTs, rawInbound),
      },
      body: rawInbound,
    });
    assert.equal(resDup.status, 200);
    const bodyDup = await resDup.json();
    assert.equal(bodyDup.duplicate, true);
    assert.equal(bodyDup.leadId, body1.leadId);

    const matchingDocs = await db
      .collection('salesPipeline')
      .where('interactionId', '==', inboundId)
      .get();
    assert.equal(matchingDocs.size, 1);

    // Outbound completion event mapped to the same lead in Firestore Emulator
    const rawOutbound = JSON.stringify({
      attempt_id: 'att_e2e_9001',
      status: 'COMPLETED',
      duration: 75,
      interaction_id: `out_${inboundId}`,
      app_id: DEFAULT_SARVAM_VOICE_CONFIG.agentId,
      app_version: 1,
      webhook_config: {
        webhook_id: 'wh_synthetic_e2e',
        metadata: {
          source: 'bhojanos',
          channel: 'outbound',
          leadId: body1.leadId,
        },
      },
    });
    const resOut = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sarvam-Timestamp': validTs,
        'Sarvam-Signature': signRawBody(FAKE_SIGNING_SECRET, validTs, rawOutbound),
      },
      body: rawOutbound,
    });
    assert.equal(resOut.status, 200);
    const bodyOut = await resOut.json();
    assert.equal(bodyOut.updatedLeadId, body1.leadId);
    assert.equal(bodyOut.callStatus, 'COMPLETED');

    const updatedSnap = await db.collection('salesPipeline').doc(body1.leadId).get();
    const updatedData = updatedSnap.data()!;
    assert.equal(updatedData.lastOutboundAttemptId, 'att_e2e_9001');
    assert.equal(updatedData.callStatus, 'COMPLETED');
    assert.equal(updatedData.callDuration, 75);
    assert.equal((updatedData.callbackHistory as any[]).length, 1);

    // Token-authenticated Instant Outbound webhook persists to Firestore Emulator idempotently
    const tokenCbPayload = JSON.stringify({
      attempt_id: 'att_e2e_inline_2',
      status: 'no_answer',
      duration: 0,
      interaction_id: `out_inline_${inboundId}`,
      failure_reason: 'No answer',
      webhook_config: {
        metadata: { source: 'bhojanos', channel: 'outbound', leadId: body1.leadId },
      },
    });
    const resInline = await fetch(
      `${baseUrl}/api/public/sarvam/voice-agent-outbound-webhook/out_e2e_tok_only`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: tokenCbPayload,
      },
    );
    assert.equal(resInline.status, 200);
    const bodyInline = await resInline.json();
    assert.equal(bodyInline.callStatus, 'NO_ANSWER');

    const resInlineDup = await fetch(
      `${baseUrl}/api/public/sarvam/voice-agent-outbound-webhook/out_e2e_tok_only`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: tokenCbPayload,
      },
    );
    assert.equal(resInlineDup.status, 200);
    assert.equal((await resInlineDup.json()).duplicate, true);

    const afterInline = (await db.collection('salesPipeline').doc(body1.leadId).get()).data()!;
    assert.equal(afterInline.callStatus, 'NO_ANSWER');
    assert.equal(afterInline.lastOutboundAttemptId, 'att_e2e_inline_2');
    assert.equal((afterInline.callbackHistory as any[]).length, 2);
  });
});
