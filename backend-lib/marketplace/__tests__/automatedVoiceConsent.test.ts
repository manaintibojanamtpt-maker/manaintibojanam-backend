import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createHmac } from 'crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import {
  evaluateAutomatedVoiceCallConsent,
  INBOUND_AUTOMATED_CONSENT_PROMPTS,
} from '../automatedVoiceConsentEvaluator.js';
import { mapSamvaadVariablesToLeadPayload } from '../samvaadPayloadMapper.js';
import {
  buildOutboundJobId,
  enqueueOutboundCallJobIfEligible,
  processDueOutboundCallJobs,
  reEvaluateAndEnqueueOutboundJob,
} from '../outboundCallQueueService.js';
import {
  getSarvamVoiceAgentConfig,
  registerSarvamVoiceAgentRoutes,
} from '../sarvamVoiceAgentRoutes.js';
import { registerBhojanosLeadRoutes } from '../bhojanosLeadRoutes.js';
import { createJsonRawBodyMiddleware } from '../../shared/jsonRawBodyMiddleware.js';

function getEmulatorDb() {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  assert.ok(emulatorHost, 'FIRESTORE_EMULATOR_HOST must be set.');
  const projectId = 'bhojanos-e2e-consent-test';
  assert.notEqual(projectId, 'bhojanos-prod', 'Refusing to run against bhojanos-prod');
  const appName = `consent-reg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const app = initializeApp({ projectId }, appName);
  const db = getFirestore(app);
  return {
    db,
    cleanup: async () => {
      await db.terminate();
      await deleteApp(app);
    },
  };
}

function signSarvamWebhook(secret: string, timestamp: string, rawBody: string): string {
  const hex = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `sha256=${hex}`;
}

const INSIDE_IST_WINDOW_MS = Date.UTC(2026, 11, 10, 5, 30, 0);

describe('Automated AI Call Consent Capture & Evidence Extraction', () => {
  it('1-5. grants consent with auditable evidence for EN, TE, HI, MR, and code-mixed affirmative replies', () => {
    const cases = [
      {
        lang: 'en',
        q: INBOUND_AUTOMATED_CONSENT_PROMPTS.en,
        a: 'Yes, please go ahead.',
      },
      {
        lang: 'te',
        q: INBOUND_AUTOMATED_CONSENT_PROMPTS.te,
        a: 'అవును, కాల్ చేయండి.',
      },
      {
        lang: 'hi',
        q: INBOUND_AUTOMATED_CONSENT_PROMPTS.hi,
        a: 'हाँ, ठीक है।',
      },
      {
        lang: 'mr',
        q: INBOUND_AUTOMATED_CONSENT_PROMPTS.mr,
        a: 'होय, चालेल.',
      },
      {
        lang: 'hi_codemix',
        q: 'May BhojanOS automated AI assistant call you for a demo follow-up?',
        a: 'Haan, call kar sakte ho.',
      },
    ];

    for (const c of cases) {
      const res = evaluateAutomatedVoiceCallConsent({
        rawSource: 'inbound_voice',
        rawTranscript: `AI: ${c.q}\nUser: ${c.a}`,
        rawLanguage: c.lang,
        interactionId: `int_${c.lang}`,
      });
      assert.equal(res.status, 'GRANTED', `Expected GRANTED for ${c.lang}`);
      assert.equal(res.source, 'inbound_voice');
      assert.ok(res.evidence);
      assert.equal(res.evidence.interactionId, `int_${c.lang}`);
      assert.equal(res.evidence.questionAsked, c.q);
      assert.equal(res.evidence.customerResponse, c.a);
    }
  });

  it('6-7. records REVOKED on explicit denial or consent withdrawal', () => {
    const denied = evaluateAutomatedVoiceCallConsent({
      rawSource: 'inbound_voice',
      rawTranscript: `AI: ${INBOUND_AUTOMATED_CONSENT_PROMPTS.en}\nUser: No, not interested.`,
      interactionId: 'int_deny',
    });
    assert.equal(denied.status, 'REVOKED');
    assert.ok(denied.evidence);

    const withdrawn = evaluateAutomatedVoiceCallConsent({
      rawConsent: 'GRANTED',
      rawSource: 'inbound_voice',
      rawTranscript: `AI: ${INBOUND_AUTOMATED_CONSENT_PROMPTS.en}\nUser: Yes.\nUser: Actually do not call me anymore.`,
      interactionId: 'int_withdraw',
    });
    assert.equal(withdrawn.status, 'REVOKED');
  });

  it('8-12. distinguishes "call anytime" after AI-call question vs callback-time question, missing, or ambiguous replies', () => {
    // 8. "call anytime" after explicit AI-call question -> GRANTED
    const afterAiQ = evaluateAutomatedVoiceCallConsent({
      rawSource: 'inbound_voice',
      rawTranscript: `AI: ${INBOUND_AUTOMATED_CONSENT_PROMPTS.en}\nUser: Sure, call anytime.`,
      interactionId: 'int_anytime_ai',
    });
    assert.equal(afterAiQ.status, 'GRANTED');

    // 9. "call anytime" after ordinary callback-time question -> NOT_ASKED
    const afterTimeQ = evaluateAutomatedVoiceCallConsent({
      rawSource: 'inbound_voice',
      rawTranscript: 'AI: What is your preferred callback time?\nUser: Call anytime.',
      interactionId: 'int_anytime_time',
    });
    assert.equal(afterTimeQ.status, 'NOT_ASKED');
    assert.equal(afterTimeQ.evidence, null);

    // 10. General contactConsent=GRANTED without automated-call question -> NOT_ASKED
    const mappedOnlyContact = mapSamvaadVariablesToLeadPayload({
      customer_name: 'Lakshmi',
      business_name: "Lakshmi's Kitchen",
      mobile_number: '+919848011122',
      contact_consent: 'GRANTED',
      preferred_contact_time: 'Anytime',
      interaction_id: 'int_lakshmi_generic',
    });
    assert.equal(mappedOnlyContact.contactConsent, 'GRANTED');
    assert.equal(mappedOnlyContact.automatedVoiceCallConsent, 'NOT_ASKED');
    assert.equal(mappedOnlyContact.automatedVoiceCallConsentEvidence, null);

    // 11. Missing transcript -> NOT_ASKED
    const missingTranscript = evaluateAutomatedVoiceCallConsent({
      rawConsent: 'GRANTED',
      rawSource: 'inbound_voice',
      interactionId: 'int_missing_tr',
    });
    assert.equal(missingTranscript.status, 'NOT_ASKED');
    assert.equal(missingTranscript.evidence, null);

    // 12. Ambiguous response -> NOT_ASKED
    const ambiguous = evaluateAutomatedVoiceCallConsent({
      rawSource: 'inbound_voice',
      rawTranscript: `AI: ${INBOUND_AUTOMATED_CONSENT_PROMPTS.en}\nUser: Maybe later, let's see.`,
      interactionId: 'int_ambiguous',
    });
    assert.equal(ambiguous.status, 'NOT_ASKED');
    assert.equal(ambiguous.evidence, null);
  });

  it('13-25. persists consent evidence, triggers queue on initial & delayed consent updates, and respects revocation in Firestore Emulator', async () => {
    const { db, cleanup } = getEmulatorDb();
    const webhookSecret = 'whsec_test_consent_e2e';
    const leadApiKey = 'lead_key_test_consent_e2e';
    const interactionId = `int_lakshmi_${Date.now()}`;

    const app = express();
    app.use(createJsonRawBodyMiddleware());

    const onLeadCreated = async (leadDoc: Record<string, unknown>) => {
      await enqueueOutboundCallJobIfEligible(db, FieldValue, leadDoc, {
        nowMs: INSIDE_IST_WINDOW_MS,
      });
    };
    const onLeadUpdated = async (leadId: string) => {
      await reEvaluateAndEnqueueOutboundJob(db, FieldValue, leadId, {
        nowMs: INSIDE_IST_WINDOW_MS,
      });
    };

    registerBhojanosLeadRoutes(app, db, {
      leadApiKey,
      fieldValue: FieldValue,
      onLeadCreated,
      onLeadUpdated,
    });
    registerSarvamVoiceAgentRoutes(app, db, {
      fieldValue: FieldValue,
      config: {
        ...getSarvamVoiceAgentConfig({}),
        webhookSigningSecret: webhookSecret,
      },
      nowMs: () => INSIDE_IST_WINDOW_MS,
      onLeadCreated,
      onLeadUpdated,
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Step A: Lead created initially WITHOUT automated consent -> NOT_QUEUED
      const initialRes = await fetch(`${baseUrl}/api/public/leads/samvaad-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bhojanos-lead-key': leadApiKey,
        },
        body: JSON.stringify({
          customer_name: 'Lakshmi',
          business_name: "Lakshmi's Kitchen",
          business_type: 'Cloud Kitchen',
          city: 'Tirupati',
          mobile_number: '+919848055566',
          contact_consent: 'GRANTED',
          preferred_contact_time: 'Anytime',
          lead_temperature: 'warm',
          interaction_id: interactionId,
        }),
      });
      assert.equal(initialRes.status, 201);
      const initialBody = await initialRes.json();
      const leadId = String(initialBody.leadId);

      // Give non-blocking hook a tick
      await new Promise((r) => setTimeout(r, 150));

      const leadSnap1 = (await db.collection('salesPipeline').doc(leadId).get()).data()!;
      assert.equal(leadSnap1.automatedVoiceCallConsent, 'NOT_ASKED');
      const jobId = buildOutboundJobId(leadId);
      assert.equal((await db.collection('outboundCallJobs').doc(jobId).get()).exists, false);

      // Step B: Later post-call Sarvam webhook arrives WITH transcript showing explicit AI-call consent
      const ts = String(Math.floor(INSIDE_IST_WINDOW_MS / 1000));
      const webhookRaw = JSON.stringify({
        interaction_id: interactionId,
        status: 'COMPLETED',
        duration: 85,
        interaction_transcript: `AI: ${INBOUND_AUTOMATED_CONSENT_PROMPTS.en}\nUser: Yes, call anytime.`,
        final_agent_variables: {
          customer_name: 'Lakshmi',
          business_name: "Lakshmi's Kitchen",
          mobile_number: '+919848055566',
          contact_consent: 'GRANTED',
          preferred_contact_time: 'Anytime',
        },
      });
      const sig = signSarvamWebhook(webhookSecret, ts, webhookRaw);

      const whRes = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sarvam-Timestamp': ts,
          'Sarvam-Signature': sig,
        },
        body: webhookRaw,
      });
      assert.equal(whRes.status, 200);
      await new Promise((r) => setTimeout(r, 250));

      // Verify existing qualification fields preserved, consent GRANTED + evidence saved, ONE job queued
      const leadSnap2 = (await db.collection('salesPipeline').doc(leadId).get()).data()!;
      assert.equal(leadSnap2.city, 'Tirupati');
      assert.equal(leadSnap2.leadTemperature, 'warm');
      assert.equal(leadSnap2.automatedVoiceCallConsent, 'GRANTED');
      assert.equal(leadSnap2.automatedVoiceCallConsentSource, 'inbound_voice');
      assert.equal(leadSnap2.automatedVoiceCallConsentEvidence.interactionId, interactionId);
      assert.match(leadSnap2.automatedVoiceCallConsentEvidence.customerResponse, /Yes, call anytime/i);

      const jobSnap = (await db.collection('outboundCallJobs').doc(jobId).get()).data()!;
      assert.equal(jobSnap.leadId, leadId);
      assert.equal(jobSnap.status, 'QUEUED');

      // Step C: Duplicate webhook does NOT create a second job
      const whDup = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sarvam-Timestamp': ts,
          'Sarvam-Signature': sig,
        },
        body: webhookRaw,
      });
      assert.equal(whDup.status, 200);
      const jobsForLead = await db.collection('outboundCallJobs').where('leadId', '==', leadId).get();
      assert.equal(jobsForLead.size, 1);

      // Step D: Subsequent consent withdrawal revokes consent and cancels queued job
      const revokeRaw = JSON.stringify({
        interaction_id: interactionId,
        status: 'COMPLETED',
        interaction_transcript: 'User: Actually do not call me anymore.',
        final_agent_variables: {
          customer_name: 'Lakshmi',
          business_name: "Lakshmi's Kitchen",
          mobile_number: '+919848055566',
          contact_consent: 'GRANTED',
        },
      });
      const revokeSig = signSarvamWebhook(webhookSecret, ts, revokeRaw);
      const revokeRes = await fetch(`${baseUrl}/api/public/sarvam/voice-agent-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sarvam-Timestamp': ts,
          'Sarvam-Signature': revokeSig,
        },
        body: revokeRaw,
      });
      assert.equal(revokeRes.status, 200);
      await new Promise((r) => setTimeout(r, 250));

      const leadSnap3 = (await db.collection('salesPipeline').doc(leadId).get()).data()!;
      assert.equal(leadSnap3.automatedVoiceCallConsent, 'REVOKED');
      assert.equal(leadSnap3.doNotCall, true);

      const jobSnap3 = (await db.collection('outboundCallJobs').doc(jobId).get()).data()!;
      assert.equal(jobSnap3.status, 'DO_NOT_CALL');

      const workerStats = await processDueOutboundCallJobs(db, FieldValue, {
        nowFn: () => INSIDE_IST_WINDOW_MS,
        dispatchCall: async () => {
          throw new Error('Must never dial a REVOKED/DO_NOT_CALL job');
        },
      });
      assert.equal(workerStats.initiated, 0);
    } finally {
      server.closeAllConnections?.();
      server.close();
      await cleanup();
    }
  });
});
