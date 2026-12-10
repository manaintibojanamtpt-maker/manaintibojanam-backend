import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildVoiceCompletionPayload,
  buildWebsiteLeadPayload,
  createInitialSamvaadDraft,
  deriveFeaturesForPainPoint,
  evaluateWebsiteConsent,
  getSamvaadCopy,
  getStepPrompt,
  mapLanguageToSarvamName,
  normalizeIndianMobile,
  postWebsiteSamvaadLead,
  prepareVoiceEndRecoveryState,
  SAMVAAD_LANGUAGES,
  validateVoiceConfirmationDraft,
} from '../../components/marketing/samvaadLeadFlow.js';
import {
  runWithSarvamProxyFetch,
  stripSarvamApiKeyHeader,
} from '../../components/marketing/sarvamProxyFetch.js';
import { extractApiErrorMessage } from '../apiErrorFormatting.js';

describe('Samvaad Website Lead Conversion Flow', () => {
  it('supports English, Telugu, Hindi, and Marathi prompts across the journey', () => {
    assert.deepEqual(
      SAMVAAD_LANGUAGES.map((l) => l.code),
      ['en', 'te', 'hi', 'mr'],
    );
    for (const lang of ['en', 'te', 'hi', 'mr'] as const) {
      const draft = createInitialSamvaadDraft(lang);
      const copy = getSamvaadCopy(lang);
      assert.ok(copy.widgetTitle.length > 0);
      assert.ok(copy.askConsent.length > 0);
      const prompt = getStepPrompt('explicit_consent', draft);
      assert.equal(prompt.quickReplies?.length, 2);
      assert.equal(prompt.quickReplies?.[0].value, 'GRANTED');
      assert.equal(prompt.quickReplies?.[1].value, 'DECLINED');
    }
  });

  it('normalizes valid Indian/E.164 mobile numbers and rejects invalid ones', () => {
    assert.equal(normalizeIndianMobile('9876543210'), '+919876543210');
    assert.equal(normalizeIndianMobile('+91 98765-43210'), '+919876543210');
    assert.equal(normalizeIndianMobile('919876543210'), '+919876543210');
    assert.equal(normalizeIndianMobile('12345'), null);
    assert.equal(normalizeIndianMobile('5876543210'), null);
  });

  it('evaluates explicit consent accurately across languages', () => {
    assert.equal(evaluateWebsiteConsent('Yes, I agree'), 'GRANTED');
    assert.equal(evaluateWebsiteConsent('అవును, సంప్రదించవచ్చు'), 'GRANTED');
    assert.equal(evaluateWebsiteConsent('हाँ, संपर्क करें'), 'GRANTED');
    assert.equal(evaluateWebsiteConsent('होय, संपर्क करा'), 'GRANTED');

    assert.equal(evaluateWebsiteConsent('No, do not contact me'), 'DECLINED');
    assert.equal(evaluateWebsiteConsent('వద్దు'), 'DECLINED');
    assert.equal(evaluateWebsiteConsent('नहीं'), 'DECLINED');
    assert.equal(evaluateWebsiteConsent('नाही'), 'DECLINED');
    assert.equal(evaluateWebsiteConsent('maybe later'), 'DECLINED');
  });

  it('builds valid lead payload only when consent is GRANTED and throws when declined', () => {
    const draft = createInitialSamvaadDraft('te');
    draft.customerName = 'Ramesh';
    draft.businessName = 'Spice Hub';
    draft.businessType = 'Cloud Kitchen';
    draft.city = 'Hyderabad';
    draft.outletCount = 3;
    draft.primaryPainPoint = 'High aggregator commissions';
    draft.interestedFeatures = deriveFeaturesForPainPoint(draft.primaryPainPoint);
    draft.mobileNumber = '9876543210';
    draft.preferredContactTime = 'Morning (10am-1pm)';

    draft.contactConsent = 'DECLINED';
    assert.throws(() => buildWebsiteLeadPayload(draft), /Explicit contact consent is required/);

    draft.contactConsent = 'GRANTED';
    const payload = buildWebsiteLeadPayload(draft);
    assert.equal(payload.source, 'bhojanos_website');
    assert.equal(payload.contactConsent, 'GRANTED');
    assert.equal(payload.mobileNumber, '+919876543210');
    assert.equal(payload.leadTemperature, 'HOT');
    assert.equal(payload.language, 'te');
    assert.equal(payload.automatedVoiceCallConsent, 'DECLINED');
    assert.ok(payload.interestedFeatures.length > 0);

    draft.automatedVoiceCallConsent = 'GRANTED';
    const autoPayload = buildWebsiteLeadPayload(draft);
    assert.equal(autoPayload.automatedVoiceCallConsent, 'GRANTED');
    assert.equal(autoPayload.automatedVoiceCallConsentTextVersion, 'bhojanos_ai_call_v1');
  });

  it('ensures SamvaadSalesAssistant is mounted in MarketingApp without auto-activating mic or exposing API key', () => {
    const root = path.resolve(process.cwd());
    const marketingApp = fs.readFileSync(path.join(root, 'src/MarketingApp.tsx'), 'utf8');
    const widget = fs.readFileSync(
      path.join(root, 'src/components/marketing/SamvaadSalesAssistant.tsx'),
      'utf8',
    );
    const superAdmin = fs.readFileSync(
      path.join(root, 'src/pages/BhojanOSSuperAdmin.tsx'),
      'utf8',
    );
    const leadsPanel = fs.readFileSync(
      path.join(root, 'src/components/admin/SuperAdminLeadsPanel.tsx'),
      'utf8',
    );

    assert.match(marketingApp, /SamvaadSalesAssistant/);
    assert.match(marketingApp, /MarketingAssistantRoot/);

    // Official Sarvam Web SDK integration without browser-native speech engine or API secret exposure
    assert.match(widget, /from 'sarvam-conv-ai-sdk\/browser'/);
    assert.match(widget, /ConversationAgent/);
    assert.match(widget, /BrowserAudioInterface/);
    assert.match(widget, /InteractionType\.CALL/);
    assert.match(widget, /apiKey:\s*''/);
    assert.match(widget, /getSarvamAppRuntimeProxyBaseUrl/);
    assert.match(widget, /getInteractionId\(\)/);
    assert.doesNotMatch(widget, /SpeechRecognition|webkitSpeechRecognition|speechSynthesis/);
    assert.doesNotMatch(widget, /BHOJANOS_LEAD_API_KEY|SARVAM_VOICE_AGENTS_API_KEY|x-bhojanos-lead-key/);
    // Voice session only starts on user click, and consent must be GRANTED before submitting lead
    assert.match(widget, /onClick=\{handleOpen\}/);
    assert.match(widget, /if \(finalDraft\.contactConsent !== 'GRANTED'\)/);

    // Command Center single-source-of-truth wiring + confirmed outbound callback UI
    assert.match(superAdmin, /SuperAdminLeadsPanel/);
    assert.match(superAdmin, /updatePlatformLead/);
    assert.match(superAdmin, /triggerLeadOutboundCall/);
    assert.match(leadsPanel, /DEMO_SCHEDULED/);
    assert.match(leadsPanel, /CONVERTED/);
    assert.match(leadsPanel, /Confirm & Call Now/);
    assert.match(leadsPanel, /Outbound Attempt ID/);
    assert.match(leadsPanel, /Awaiting AI call/);
    assert.match(leadsPanel, /AI Outbound Qualification & Status/);
    assert.match(leadsPanel, /DO NOT CALL/);
    assert.match(leadsPanel, /Auditable Automated-Call Consent Evidence/);
    assert.match(leadsPanel, /Queue Diagnostic:/);
    assert.match(leadsPanel, /getOutboundBlockingReason/);
    assert.match(widget, /samvaad-automated-voice-consent/);
  });

  it('strips x-api-key header on Sarvam runtime proxy fetch and maps languages cleanly', async () => {
    assert.equal(mapLanguageToSarvamName('en'), 'English');
    assert.equal(mapLanguageToSarvamName('te'), 'Telugu');
    assert.equal(mapLanguageToSarvamName('hi'), 'Hindi');
    assert.equal(mapLanguageToSarvamName('mr'), 'Marathi');

    const cleanedObj = stripSarvamApiKeyHeader({
      'X-API-Key': '',
      'Content-Type': 'application/json',
    }) as Record<string, string>;
    assert.equal('X-API-Key' in cleanedObj, false);
    assert.equal(cleanedObj['Content-Type'], 'application/json');

    const originalFetch = globalThis.fetch;
    let capturedHeaders: Record<string, string> = {};
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      capturedHeaders = (init?.headers as Record<string, string>) || {};
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      await runWithSarvamProxyFetch(
        'https://manaintibojanam-backend.onrender.com/api/public/sarvam/app-runtime/',
        async () => {
          await fetch(
            'https://manaintibojanam-backend.onrender.com/api/public/sarvam/app-runtime/orgs/1/workspaces/2/apps/3/url',
            { headers: { 'X-API-Key': 'should-be-stripped', Accept: 'application/json' } },
          );
        },
      );
      assert.equal('X-API-Key' in capturedHeaders, false);
      assert.equal(capturedHeaders.Accept, 'application/json');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('normalizes structured Sarvam 422 provider errors without [object Object] and leaks no outbound token in src', () => {
    const formatted = extractApiErrorMessage({
      error: {
        message: '(422) Invalid Parameter',
        code: 'INVALID_PARAMETER',
        data: { details: 'webhook_config.url: Field required' },
      },
      details: 'webhook_config.url: Field required',
    });
    assert.equal(formatted.message, '(422) Invalid Parameter: webhook_config.url: Field required');
    assert.equal(formatted.message.includes('[object Object]'), false);
    assert.equal(formatted.code, 'INVALID_PARAMETER');

    const root = path.resolve(process.cwd());
    const apiTs = fs.readFileSync(path.join(root, 'src/services/api.ts'), 'utf8');
    const panelTs = fs.readFileSync(
      path.join(root, 'src/components/admin/SuperAdminLeadsPanel.tsx'),
      'utf8',
    );
    assert.doesNotMatch(apiTs, /SARVAM_VOICE_OUTBOUND_WEBHOOK_TOKEN|SARVAM_VOICE_AGENTS_API_KEY/);
    assert.doesNotMatch(panelTs, /SARVAM_VOICE_OUTBOUND_WEBHOOK_TOKEN|SARVAM_VOICE_AGENTS_API_KEY/);
  });

  it('validates browser voice completion, requires explicit consent, and preserves interactionId without stale state', () => {
    const incomplete = createInitialSamvaadDraft('en');
    const incompleteCheck = validateVoiceConfirmationDraft(incomplete);
    assert.equal(incompleteCheck.valid, false);
    assert.ok(incompleteCheck.errors.length >= 3);
    assert.throws(() => buildVoiceCompletionPayload(incomplete), /name is required/i);

    const noConsent = createInitialSamvaadDraft('en');
    noConsent.customerName = 'Kalyan';
    noConsent.businessName = 'Vishwas Home Made Foods';
    noConsent.mobileNumber = '8885668863';
    noConsent.contactConsent = 'NOT_ASKED';
    assert.throws(() => buildVoiceCompletionPayload(noConsent), /consent/i);

    const recovery = prepareVoiceEndRecoveryState(noConsent, '20261209/80da08e2-00:36:23-aw15e9be');
    assert.equal(recovery.shouldShowConfirmation, true);
    assert.equal(recovery.draft.channel, 'web_voice');
    assert.equal(recovery.draft.interactionId, '20261209/80da08e2-00:36:23-aw15e9be');
    assert.equal(recovery.draft.contactConsent, 'NOT_ASKED');

    const confirmed = {
      ...recovery.draft,
      city: 'Tirupati',
      outletCount: 5,
      contactConsent: 'GRANTED' as const,
    };
    const payload = buildVoiceCompletionPayload(confirmed, '20261209/80da08e2-00:36:23-aw15e9be');
    assert.equal(payload.channel, 'web_voice');
    assert.equal(payload.source, 'bhojanos_website');
    assert.equal(payload.interactionId, '20261209/80da08e2-00:36:23-aw15e9be');
    assert.equal(payload.mobileNumber, '+918885668863');
    assert.equal(payload.contactConsent, 'GRANTED');

    const root = path.resolve(process.cwd());
    const widget = fs.readFileSync(
      path.join(root, 'src/components/marketing/SamvaadSalesAssistant.tsx'),
      'utf8',
    );
    assert.match(widget, /draftRef/);
    assert.match(widget, /openVoiceRecoveryFromLatest/);
    assert.match(widget, /samvaad-voice-recovery-form/);
  });

  it('handles transient server errors without false success and treats 409 duplicate retry cleanly', async () => {
    const originalFetch = globalThis.fetch;
    let attempt = 0;
    globalThis.fetch = (async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ success: false, error: 'Service temporarily unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (attempt === 2) {
        return new Response(JSON.stringify({ success: true, leadId: 'lead_voice_123', status: 'NEW' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          success: false,
          duplicate: true,
          leadId: 'lead_voice_123',
          status: 'NEW',
          error: 'Duplicate lead: interactionId already registered.',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      await assert.rejects(
        () => postWebsiteSamvaadLead('https://manaintibojanam-backend.onrender.com', { customerName: 'Kalyan' }),
        /Service temporarily unavailable/,
      );
      const created = await postWebsiteSamvaadLead('https://manaintibojanam-backend.onrender.com', { customerName: 'Kalyan' });
      assert.equal(created.success, true);
      assert.equal(created.leadId, 'lead_voice_123');

      const duplicateRetry = await postWebsiteSamvaadLead('https://manaintibojanam-backend.onrender.com', { customerName: 'Kalyan' });
      assert.equal(duplicateRetry.success, true);
      assert.equal(duplicateRetry.leadId, 'lead_voice_123');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
