import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { initializeApp, getApps, deleteApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import {
  buildOutboundJobId,
  computeNextAllowedCallMs,
  enqueueOutboundCallJobIfEligible,
  evaluateOutboundCallEligibility,
  isWithinIstCallingWindow,
  processDueOutboundCallJobs,
  reconcileOutboundJobFromWebhook,
} from '../outboundCallQueueService.js';
import {
  parseSarvamOutboundVariables,
  SARVAM_OUTBOUND_AGENT_INSTRUCTION,
  SARVAM_OUTBOUND_OUTPUT_VARIABLES,
} from '../sarvamOutboundAgentPrompt.js';
import {
  dispatchSarvamOutboundCall,
  getSarvamVoiceAgentConfig,
  registerSarvamVoiceAgentRoutes,
} from '../sarvamVoiceAgentRoutes.js';
import { createBhojanosLead } from '../bhojanosLeadRoutes.js';
import { createJsonRawBodyMiddleware } from '../../shared/jsonRawBodyMiddleware.js';

function getEmulatorDb() {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  assert.ok(emulatorHost, 'FIRESTORE_EMULATOR_HOST must be set for Phase 7 emulator tests.');
  const projectId = process.env.GCLOUD_PROJECT || 'bhojanos-e2e-webhook-test';
  assert.notEqual(projectId, 'bhojanos-prod', 'Refusing to run tests against bhojanos-prod');

  const appName = `phase7-outbound-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const app = initializeApp({ projectId }, appName);
  return {
    db: getFirestore(app),
    cleanup: () => deleteApp(app),
  };
}

// 11:00 IST on 2026-12-10 = 05:30 UTC
const INSIDE_IST_WINDOW_MS = Date.UTC(2026, 11, 10, 5, 30, 0);
// 21:00 IST on 2026-12-10 = 15:30 UTC
const OUTSIDE_IST_WINDOW_MS = Date.UTC(2026, 11, 10, 15, 30, 0);

describe('Phase 7 Automated AI Outbound Lead Qualification & Queue', () => {
  it('enforces distinct automatedVoiceCallConsent, phone validation, DNC, and IST calling hours', () => {
    assert.equal(isWithinIstCallingWindow(INSIDE_IST_WINDOW_MS, 9, 18), true);
    assert.equal(isWithinIstCallingWindow(OUTSIDE_IST_WINDOW_MS, 9, 18), false);
    const nextAllowed = computeNextAllowedCallMs(OUTSIDE_IST_WINDOW_MS, 9, 18);
    assert.equal(isWithinIstCallingWindow(nextAllowed, 9, 18), true);
    assert.ok(nextAllowed > OUTSIDE_IST_WINDOW_MS);

    // Generic contactConsent=GRANTED without automatedVoiceCallConsent=GRANTED is rejected
    const genericOnly = evaluateOutboundCallEligibility(
      {
        leadId: 'lead_1',
        mobileNumber: '+919876543210',
        status: 'NEW',
        contactConsent: 'GRANTED',
        automatedVoiceCallConsent: 'NOT_ASKED',
      },
      INSIDE_IST_WINDOW_MS,
    );
    assert.equal(genericOnly.eligible, false);
    assert.equal(genericOnly.reason, 'MISSING_AUTOMATED_VOICE_CONSENT');

    // Invalid phone rejected
    const badPhone = evaluateOutboundCallEligibility(
      {
        leadId: 'lead_2',
        mobileNumber: '12345',
        status: 'NEW',
        automatedVoiceCallConsent: 'GRANTED',
      },
      INSIDE_IST_WINDOW_MS,
    );
    assert.equal(badPhone.eligible, false);
    assert.equal(badPhone.reason, 'INVALID_PHONE_NUMBER');

    // DO_NOT_CALL rejected
    const dnc = evaluateOutboundCallEligibility(
      {
        leadId: 'lead_3',
        mobileNumber: '+919876543210',
        status: 'NEW',
        automatedVoiceCallConsent: 'GRANTED',
        doNotCall: true,
      },
      INSIDE_IST_WINDOW_MS,
    );
    assert.equal(dnc.eligible, false);
    assert.equal(dnc.reason, 'DO_NOT_CALL');

    // Eligible lead passes
    const ok = evaluateOutboundCallEligibility(
      {
        leadId: 'lead_4',
        mobileNumber: '9876543210',
        status: 'NEW',
        automatedVoiceCallConsent: 'GRANTED',
      },
      INSIDE_IST_WINDOW_MS,
    );
    assert.equal(ok.eligible, true);
    assert.equal(ok.normalizedPhone, '+919876543210');
  });

  it('parses structured Sarvam outbound variables and preserves unknown/ambiguous fields as null', () => {
    assert.match(SARVAM_OUTBOUND_AGENT_INSTRUCTION, /AI-assisted/i);
    assert.match(SARVAM_OUTBOUND_AGENT_INSTRUCTION, /English, Telugu, Hindi, and Marathi/i);
    assert.equal(SARVAM_OUTBOUND_OUTPUT_VARIABLES.length, 23);

    const parsed = parseSarvamOutboundVariables({
      confirmedCustomerName: 'Kalyan',
      confirmedBusinessName: 'Vishwas Home Made Foods',
      businessType: 'Catering',
      city: 'Tirupati',
      outletCount: '5',
      currentPOS: 'unknown',
      currentWorkflow: 'Manual WhatsApp and phone orders',
      primaryPainPoint: 'Order chaos across 5 kitchens',
      requiredFeatures: ['Unified KDS', 'WhatsApp AI Order Capture'],
      preferredLanguage: 'Telugu',
      decisionMaker: 'yes',
      budgetRange: 'not sure',
      purchaseTimeline: 'This month',
      demoRequested: true,
      preferredDemoDate: '2026-12-12 11:00 AM',
      preferredContactTime: 'Morning 10am-12pm',
      followUpRequested: false,
      humanAssistanceRequested: false,
      doNotCallRequested: false,
      qualificationStatus: 'qualified',
      callDisposition: 'demo_booked',
      missingFields: ['currentPOS', 'budgetRange'],
      summary: 'Owner confirmed 5 outlets in Tirupati and requested a product demo.',
    });

    assert.equal(parsed.confirmedCustomerName, 'Kalyan');
    assert.equal(parsed.outletCount, 5);
    assert.equal(parsed.currentPOS, null);
    assert.equal(parsed.budgetRange, null);
    assert.equal(parsed.decisionMaker, true);
    assert.equal(parsed.demoRequested, true);
    assert.equal(parsed.qualificationStatus, 'QUALIFIED');
    assert.deepEqual(parsed.requiredFeatures, ['Unified KDS', 'WhatsApp AI Order Capture']);
    assert.deepEqual(parsed.missingFields, ['currentPOS', 'budgetRange']);
  });

  it('handles Sarvam API success, failure, and missing telephony configuration safely', async () => {
    const missingCfg = getSarvamVoiceAgentConfig({});
    const missingRes = await dispatchSarvamOutboundCall({
      config: missingCfg,
      userPhoneNumber: '+919876543210',
      leadId: 'lead_missing_cfg',
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.missingConfig, true);

    const validCfg = getSarvamVoiceAgentConfig({
      SARVAM_VOICE_AGENTS_API_KEY: 'test-sarvam-key',
      SARVAM_VOICE_OUTBOUND_WEBHOOK_TOKEN: 'test-webhook-token',
    });

    const okRes = await dispatchSarvamOutboundCall({
      config: validCfg,
      userPhoneNumber: '+919876543210',
      leadId: 'lead_ok',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ attempt_id: 'att_phase7_001' }), { status: 200 })) as typeof fetch,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.attemptId, 'att_phase7_001');

    const failRes = await dispatchSarvamOutboundCall({
      config: validCfg,
      userPhoneNumber: '+919876543210',
      leadId: 'lead_fail',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ message: 'Upstream busy', code: 'UPSTREAM_503' }), {
          status: 503,
        })) as typeof fetch,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.retryable, true);
  });

  it('persists atomic outbox jobs, prevents duplicates, enforces worker leases, and handles webhook outcomes in Firestore Emulator', async () => {
    const { db, cleanup } = getEmulatorDb();
    const interactionId = `phase7_e2e_${Date.now()}`;

    try {
      // 1. Lead without automatedVoiceCallConsent creates NO outbound job
      const noAutoRes = await createBhojanosLead(
        db,
        FieldValue,
        {
          customerName: 'No Auto Call',
          businessName: 'Silent Kitchen',
          mobileNumber: '+919876540001',
          contactConsent: 'GRANTED',
          automatedVoiceCallConsent: 'NOT_ASKED',
          interactionId: `${interactionId}_noauto`,
        },
        {
          correlationId: 'corr-noauto',
          onLeadCreated: async (leadDoc) => {
            await enqueueOutboundCallJobIfEligible(db, FieldValue, leadDoc, {
              nowMs: INSIDE_IST_WINDOW_MS,
            });
          },
        },
      );
      assert.equal(noAutoRes.status, 201);
      const noAutoLeadId = String(noAutoRes.body.leadId);
      const noAutoJobSnap = await db
        .collection('outboundCallJobs')
        .doc(buildOutboundJobId(noAutoLeadId))
        .get();
      assert.equal(noAutoJobSnap.exists, false);

      // 2. Consented lead creates exactly ONE deterministic job even on duplicate enqueue
      let enqueuedLeadDoc: Record<string, unknown> | null = null;
      const autoRes = await createBhojanosLead(
        db,
        FieldValue,
        {
          customerName: 'Kalyan QA',
          businessName: 'Vishwas QA Foods',
          mobileNumber: '+919876540002',
          contactConsent: 'GRANTED',
          automatedVoiceCallConsent: 'GRANTED',
          automatedVoiceCallConsentSource: 'website_voice_recovery_form',
          automatedVoiceCallConsentTextVersion: 'bhojanos_ai_call_v1',
          interactionId: `${interactionId}_auto`,
        },
        {
          correlationId: 'corr-auto',
          onLeadCreated: (leadDoc) => {
            enqueuedLeadDoc = leadDoc;
          },
        },
      );
      assert.equal(autoRes.status, 201);
      assert.ok(enqueuedLeadDoc);
      const leadId = String(autoRes.body.leadId);

      const firstEnqueue = await enqueueOutboundCallJobIfEligible(db, FieldValue, enqueuedLeadDoc!, {
        nowMs: INSIDE_IST_WINDOW_MS,
      });
      const dupEnqueue = await enqueueOutboundCallJobIfEligible(db, FieldValue, enqueuedLeadDoc!, {
        nowMs: INSIDE_IST_WINDOW_MS,
      });
      assert.equal(firstEnqueue.enqueued, true);
      assert.equal(firstEnqueue.status, 'QUEUED');
      assert.equal(dupEnqueue.enqueued, false);
      assert.equal(dupEnqueue.duplicate, true);
      assert.equal(dupEnqueue.jobId, firstEnqueue.jobId);

      // 3. Concurrent workers: only ONE dials the job due to Firestore transaction lease
      let dialCount = 0;
      const [w1, w2] = await Promise.all([
        processDueOutboundCallJobs(db, FieldValue, {
          nowFn: () => INSIDE_IST_WINDOW_MS,
          workerId: 'worker_1',
          dispatchCall: async () => {
            dialCount += 1;
            return { ok: true, attemptId: 'att_concurrent_1' };
          },
        }),
        processDueOutboundCallJobs(db, FieldValue, {
          nowFn: () => INSIDE_IST_WINDOW_MS,
          workerId: 'worker_2',
          dispatchCall: async () => {
            dialCount += 1;
            return { ok: true, attemptId: 'att_concurrent_2' };
          },
        }),
      ]);
      assert.equal(dialCount, 1);
      assert.equal(w1.initiated + w2.initiated, 1);

      // 4. Outbound webhook updates original lead, persists transcript & variables, and handles duplicate delivery
      const app = express();
      app.use(createJsonRawBodyMiddleware());
      registerSarvamVoiceAgentRoutes(app, db, {
        fieldValue: FieldValue,
        config: {
          ...getSarvamVoiceAgentConfig({}),
          apiKey: 'sarvam-key-test',
          outboundWebhookToken: 'out-tok-phase7',
        },
        nowMs: () => INSIDE_IST_WINDOW_MS + 60_000,
      });
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;

      try {
        const webhookPayload = {
          attempt_id: 'att_concurrent_1',
          status: 'connected',
          duration: 94,
          interaction_id: 'int_phase7_999',
          interaction_transcript: 'AI: Hello Kalyan... User: Yes, 5 outlets in Tirupati.',
          final_agent_variables: {
            confirmedCustomerName: 'Kalyan QA',
            confirmedBusinessName: 'Vishwas QA Foods',
            city: 'Tirupati',
            outletCount: 5,
            demoRequested: true,
            preferredDemoDate: '2026-12-12 11:00 AM',
            qualificationStatus: 'QUALIFIED',
            callDisposition: 'DEMO_BOOKED',
            missingFields: ['budgetRange'],
            summary: 'Confirmed 5 outlets in Tirupati; demo requested.',
          },
          webhook_config: {
            metadata: { source: 'bhojanos', channel: 'outbound', leadId },
          },
        };

        const wh1 = await fetch(
          `http://127.0.0.1:${port}/api/public/sarvam/voice-agent-outbound-webhook/out-tok-phase7`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(webhookPayload),
          },
        );
        assert.equal(wh1.status, 200);
        const wh1Body = await wh1.json();
        assert.equal(wh1Body.outboundCallStatus, 'COMPLETED');

        // Duplicate delivery -> idempotent
        const wh2 = await fetch(
          `http://127.0.0.1:${port}/api/public/sarvam/voice-agent-outbound-webhook/out-tok-phase7`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(webhookPayload),
          },
        );
        assert.equal(wh2.status, 200);
        const wh2Body = await wh2.json();
        assert.equal(wh2Body.duplicate, true);

        const updatedLead = (await db.collection('salesPipeline').doc(leadId).get()).data()!;
        assert.equal(updatedLead.outboundCallStatus, 'COMPLETED');
        assert.equal(updatedLead.qualificationStatus, 'QUALIFIED');
        assert.equal(updatedLead.demoRequested, true);
        assert.equal(updatedLead.city, 'Tirupati');
        assert.equal(updatedLead.outletCount, 5);
        assert.equal(
          updatedLead.interactionTranscript,
          'AI: Hello Kalyan... User: Yes, 5 outlets in Tirupati.',
        );
        assert.equal((updatedLead.callbackHistory as unknown[]).length, 1);

        // 5. Reconcile NO_ANSWER retry, CALLBACK_REQUESTED, HUMAN_HANDOFF, and DO_NOT_CALL opt-out
        const noAns = await reconcileOutboundJobFromWebhook(db, FieldValue, {
          leadId,
          attemptId: 'att_retry_1',
          interactionId: null,
          callStatus: 'NO_ANSWER',
          doNotCallRequested: null,
          humanAssistanceRequested: null,
          followUpRequested: null,
          preferredContactTime: null,
          failureReason: null,
          nowMs: INSIDE_IST_WINDOW_MS,
        });
        assert.equal(noAns.finalJobStatus, 'NO_ANSWER');

        const cbRes = await reconcileOutboundJobFromWebhook(db, FieldValue, {
          leadId,
          attemptId: 'att_cb_1',
          interactionId: null,
          callStatus: 'CONNECTED',
          doNotCallRequested: false,
          humanAssistanceRequested: false,
          followUpRequested: true,
          preferredContactTime: 'Tomorrow 4 PM',
          failureReason: null,
          nowMs: INSIDE_IST_WINDOW_MS,
        });
        assert.equal(cbRes.finalJobStatus, 'CALLBACK_REQUESTED');

        const handoffRes = await reconcileOutboundJobFromWebhook(db, FieldValue, {
          leadId,
          attemptId: 'att_human_1',
          interactionId: null,
          callStatus: 'CONNECTED',
          doNotCallRequested: false,
          humanAssistanceRequested: true,
          followUpRequested: false,
          preferredContactTime: null,
          failureReason: null,
          nowMs: INSIDE_IST_WINDOW_MS,
        });
        assert.equal(handoffRes.finalJobStatus, 'HUMAN_HANDOFF');

        // Opt-out webhook immediately marks DO_NOT_CALL and revokes automatedVoiceCallConsent
        const dncRes = await fetch(
          `http://127.0.0.1:${port}/api/public/sarvam/voice-agent-outbound-webhook/out-tok-phase7`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              attempt_id: 'att_dnc_1',
              status: 'connected',
              duration: 18,
              final_agent_variables: { doNotCallRequested: true },
              webhook_config: { metadata: { source: 'bhojanos', channel: 'outbound', leadId } },
            }),
          },
        );
        assert.equal(dncRes.status, 200);
        const dncLead = (await db.collection('salesPipeline').doc(leadId).get()).data()!;
        assert.equal(dncLead.doNotCall, true);
        assert.equal(dncLead.automatedVoiceCallConsent, 'REVOKED');
        assert.equal(dncLead.outboundCallStatus, 'DO_NOT_CALL');
      } finally {
        server.close();
      }
    } finally {
      await cleanup();
    }
  });
});
