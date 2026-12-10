import type { Express, Request, Response } from 'express';
import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import rateLimit from 'express-rate-limit';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import {
  evaluateExplicitConsent,
  mapSamvaadVariablesToLeadPayload,
} from './samvaadPayloadMapper.js';
import {
  AUTOMATED_VOICE_CALL_CONSENT_VERSION,
  AUTOMATED_VOICE_CALL_PURPOSE,
  evaluateAutomatedVoiceCallConsent,
} from './automatedVoiceConsentEvaluator.js';

export type RequireSuperadminFn = (req: Request, res: Response, next: () => void) => void | Promise<void>;

export interface BhojanosLeadRoutesOptions {
  leadApiKey?: string;
  fieldValue: typeof FieldValue;
  requireSuperadmin?: RequireSuperadminFn;
  onLeadCreated?: (leadDoc: Record<string, unknown>) => Promise<void> | void;
  onLeadUpdated?: (leadId: string) => Promise<void> | void;
  log?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

const VALID_LEAD_TEMPERATURES = new Set([
  'hot',
  'warm',
  'cold',
  'nurture',
  'not_qualified',
  'unassessed',
]);

export const LEAD_STATUS_TO_STAGE: Record<string, string> = {
  NEW: 'new',
  CONTACTED: 'contacted',
  DEMO_SCHEDULED: 'demo_scheduled',
  DEMO_COMPLETED: 'demo_completed',
  ONBOARDING: 'onboarding',
  CONVERTED: 'converted',
  LOST: 'lost',
};

const VALID_FUNNEL_EVENTS = new Set([
  'website_visit',
  'widget_open',
  'conversation_start',
  'conversation_complete',
  'business_qualified',
  'mobile_collected',
  'consent_granted',
]);

function trimString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

export function normalizeMobileNumber(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
    return `+91${digits}`;
  }
  if (digits.length === 12 && digits.startsWith('91') && /^[6-9]\d{9}$/.test(digits.slice(2))) {
    return `+${digits}`;
  }
  if (trimmed.startsWith('+') && digits.length >= 10 && digits.length <= 15) {
    return `+${digits}`;
  }
  return null;
}

function maskMobile(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 4 ? `******${digits.slice(-4)}` : '******';
}

function safeEqualSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function buildDeterministicLeadId(interactionId: string): string {
  const hash = createHash('sha256').update(interactionId).digest('hex').slice(0, 24);
  return `lead_${hash}`;
}

export async function createBhojanosLead(
  db: Firestore,
  fieldValue: typeof FieldValue,
  body: Record<string, unknown>,
  meta: {
    correlationId: string;
    log?: BhojanosLeadRoutesOptions['log'];
    onLeadCreated?: BhojanosLeadRoutesOptions['onLeadCreated'];
  },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawConsent = typeof body.contactConsent === 'string' ? body.contactConsent.trim().toUpperCase() : '';
  if (rawConsent !== 'GRANTED') {
    return {
      status: 400,
      body: {
        success: false,
        error: 'Explicit contactConsent=GRANTED is required to register a lead.',
      },
    };
  }

  const normalizedMobile = normalizeMobileNumber(body.mobileNumber);
  if (!normalizedMobile) {
    return {
      status: 400,
      body: {
        success: false,
        error: 'A valid mobileNumber is required.',
      },
    };
  }

  const customerName = trimString(body.customerName, 120);
  const businessName = trimString(body.businessName, 160);
  if (!customerName || customerName.length < 2) {
    return {
      status: 400,
      body: {
        success: false,
        error: 'customerName is required (minimum 2 characters).',
      },
    };
  }
  if (!businessName || businessName.length < 2) {
    return {
      status: 400,
      body: {
        success: false,
        error: 'businessName is required (minimum 2 characters).',
      },
    };
  }

  let outletCount: number | null = null;
  if (body.outletCount !== undefined && body.outletCount !== null && body.outletCount !== '') {
    const parsedCount = Number(body.outletCount);
    if (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 10000) {
      return {
        status: 400,
        body: {
          success: false,
          error: 'outletCount must be an integer between 1 and 10000.',
        },
      };
    }
    outletCount = parsedCount;
  }

  let interestedFeatures: string[] = [];
  if (Array.isArray(body.interestedFeatures)) {
    interestedFeatures = body.interestedFeatures
      .map((item) => trimString(item, 80))
      .filter((item): item is string => Boolean(item))
      .slice(0, 20);
  } else if (typeof body.interestedFeatures === 'string') {
    interestedFeatures = body.interestedFeatures
      .split(',')
      .map((item) => item.trim().slice(0, 80))
      .filter(Boolean)
      .slice(0, 20);
  } else if (body.interestedFeatures !== undefined && body.interestedFeatures !== null) {
    return {
      status: 400,
      body: {
        success: false,
        error: 'interestedFeatures must be an array of strings or a comma-separated string.',
      },
    };
  }

  const rawTemp = trimString(body.leadTemperature, 20)?.toLowerCase();
  if (rawTemp && !VALID_LEAD_TEMPERATURES.has(rawTemp)) {
    return {
      status: 400,
      body: {
        success: false,
        error: 'leadTemperature must be one of: HOT, WARM, NURTURE, NOT_QUALIFIED, UNASSESSED (or cold).',
      },
    };
  }

  const interactionId = trimString(body.interactionId, 128) ?? null;
  const nowIso = new Date().toISOString();
  const leadId = interactionId ? buildDeterministicLeadId(interactionId) : `lead_${randomUUID()}`;

  const rawAutoVoiceConsent =
    typeof body.automatedVoiceCallConsent === 'string'
      ? body.automatedVoiceCallConsent.trim().toUpperCase()
      : '';
  const hasExplicitEvidenceObj =
    body.automatedVoiceCallConsentEvidence &&
    typeof body.automatedVoiceCallConsentEvidence === 'object';
  const rawAutoSource = trimString(body.automatedVoiceCallConsentSource, 120) ?? null;
  const normalizedAutoSource =
    rawAutoSource && rawAutoSource.toLowerCase().includes('website')
      ? 'website'
      : rawAutoSource === 'manual'
        ? 'manual'
        : rawAutoSource
          ? 'inbound_voice'
          : null;

  const evaluatedAuto = hasExplicitEvidenceObj
    ? {
        status:
          rawAutoVoiceConsent === 'GRANTED'
            ? ('GRANTED' as const)
            : rawAutoVoiceConsent === 'REVOKED' || rawAutoVoiceConsent === 'DECLINED'
              ? ('REVOKED' as const)
              : ('NOT_ASKED' as const),
        source: normalizedAutoSource,
        textVersion:
          trimString(body.automatedVoiceCallConsentTextVersion, 64) ??
          AUTOMATED_VOICE_CALL_CONSENT_VERSION,
        purpose:
          trimString(body.automatedVoiceCallPurpose, 200) ??
          AUTOMATED_VOICE_CALL_PURPOSE,
        evidence: body.automatedVoiceCallConsentEvidence,
      }
    : evaluateAutomatedVoiceCallConsent({
        rawConsent: body.automatedVoiceCallConsent,
        rawSource: body.automatedVoiceCallConsentSource ?? body.source ?? body.channel,
        rawQuestionAsked: body.automatedVoiceCallConsentQuestion,
        rawCustomerResponse: body.automatedVoiceCallConsentResponse,
        rawTranscript: body.interactionTranscript ?? body.interaction_transcript,
        rawLanguage: body.language ?? body.preferredLanguage,
        doNotCallRequested: body.doNotCallRequested,
        interactionId,
        nowIso,
      });

  const automatedVoiceCallConsent = evaluatedAuto.status;

  const leadDoc = {
    leadId,
    customerName,
    ownerName: customerName,
    businessName,
    kitchenName: businessName,
    businessType: trimString(body.businessType, 64) ?? null,
    city: trimString(body.city, 100) ?? null,
    outletCount,
    currentPos: trimString(body.currentPos, 100) ?? null,
    primaryPainPoint: trimString(body.primaryPainPoint, 500) ?? null,
    interestedFeatures,
    mobileNumber: normalizedMobile,
    phone: normalizedMobile,
    contact: {
      phone: normalizedMobile,
    },
    contactPreference: trimString(body.contactPreference, 32) ?? null,
    contactConsent: 'GRANTED',
    consent: {
      status: 'GRANTED',
      grantedAt: nowIso,
      purpose: 'BhojanOS sales and onboarding assistant follow-up',
    },
    automatedVoiceCallConsent,
    automatedVoiceCallConsentAt: automatedVoiceCallConsent !== 'NOT_ASKED' ? nowIso : null,
    automatedVoiceCallConsentSource: evaluatedAuto.source ?? normalizedAutoSource,
    automatedVoiceCallConsentTextVersion:
      automatedVoiceCallConsent !== 'NOT_ASKED' ? evaluatedAuto.textVersion : null,
    automatedVoiceCallPurpose:
      automatedVoiceCallConsent !== 'NOT_ASKED' ? evaluatedAuto.purpose : null,
    automatedVoiceCallConsentEvidence: evaluatedAuto.evidence ?? null,
    doNotCall: automatedVoiceCallConsent === 'REVOKED',
    preferredContactTime: trimString(body.preferredContactTime, 100) ?? null,
    leadTemperature: rawTemp ?? null,
    leadSummary: trimString(body.leadSummary, 2000) ?? null,
    callSummary: trimString(body.callSummary, 4000) ?? null,
    interactionId,
    source: trimString(body.source, 100) ?? 'sarvam_samvaad',
    channel: trimString(body.channel, 100) ?? 'voice',
    status: 'NEW',
    stage: 'new',
    mobileVerificationStatus: 'UNVERIFIED',
    correlationId: meta.correlationId,
    createdAt: fieldValue.serverTimestamp(),
    updatedAt: fieldValue.serverTimestamp(),
  };

  try {
    const collectionRef = db.collection('salesPipeline');
    const docRef = collectionRef.doc(leadId);

    if (interactionId) {
      const existingSnap = await docRef.get();
      if (existingSnap.exists) {
        const existingData = (existingSnap.data() ?? {}) as Record<string, unknown>;
        meta.log?.('info', 'Duplicate BhojanOS lead interactionId rejected', {
          correlationId: meta.correlationId,
          leadId,
          interactionId,
        });
        return {
          status: 409,
          body: {
            success: false,
            error: 'Duplicate lead: interactionId already registered.',
            leadId,
            status: typeof existingData.status === 'string' ? existingData.status : 'NEW',
            duplicate: true,
          },
        };
      }
    }

    if (typeof docRef.create === 'function') {
      await docRef.create(leadDoc);
    } else {
      await docRef.set(leadDoc);
    }

    meta.log?.('info', 'Registered BhojanOS sales lead', {
      correlationId: meta.correlationId,
      leadId,
      interactionId,
      maskedPhone: maskMobile(normalizedMobile),
      source: leadDoc.source,
      channel: leadDoc.channel,
    });

    if (meta.onLeadCreated) {
      void Promise.resolve(meta.onLeadCreated(leadDoc)).catch((hookErr: unknown) => {
        meta.log?.('warn', 'onLeadCreated hook failed (non-blocking)', {
          correlationId: meta.correlationId,
          leadId,
          error: hookErr instanceof Error ? hookErr.message : String(hookErr),
        });
      });
    }

    return {
      status: 201,
      body: {
        success: true,
        leadId,
        status: 'NEW',
      },
    };
  } catch (err: unknown) {
    const code = (err as { code?: unknown })?.code;
    const msg = err instanceof Error ? err.message : String(err);
    if (code === 6 || msg.toLowerCase().includes('already exists')) {
      return {
        status: 409,
        body: {
          success: false,
          error: 'Duplicate lead: interactionId already registered.',
          leadId,
          status: 'NEW',
          duplicate: true,
        },
      };
    }
    meta.log?.('error', 'Failed to persist BhojanOS sales lead', {
      correlationId: meta.correlationId,
      error: msg,
    });
    return {
      status: 500,
      body: {
        success: false,
        error: 'Failed to register lead.',
      },
    };
  }
}

export function registerBhojanosLeadRoutes(
  app: Express,
  db: Firestore,
  options: BhojanosLeadRoutesOptions,
): void {
  const leadRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: 'Too many lead registration requests. Please retry shortly.',
    },
  });

  const verifyApiKey = (req: Request, res: Response, correlationId: string): boolean => {
    const configuredKey = (options.leadApiKey ?? process.env.BHOJANOS_LEAD_API_KEY ?? '').trim();
    if (!configuredKey) {
      options.log?.('error', 'BhojanOS lead API key is not configured on server', { correlationId });
      res.status(503).json({
        success: false,
        error: 'Lead registration service is not configured.',
      });
      return false;
    }

    const providedKey = typeof req.headers['x-bhojanos-lead-key'] === 'string'
      ? req.headers['x-bhojanos-lead-key'].trim()
      : '';
    if (!providedKey || !safeEqualSecret(providedKey, configuredKey)) {
      options.log?.('warn', 'Rejected unauthorized BhojanOS lead registration attempt', { correlationId });
      res.status(401).json({
        success: false,
        error: 'Unauthorized: Valid x-bhojanos-lead-key header is required.',
      });
      return false;
    }
    return true;
  };

  // 1. Canonical Server-to-Server Lead Registration Endpoint
  app.post('/api/public/leads/bhojanos', leadRateLimiter, async (req: Request, res: Response) => {
    const correlationId = (req.headers['x-correlation-id'] as string | undefined) || `lead-${randomUUID()}`;
    res.setHeader('x-correlation-id', correlationId);

    if (!verifyApiKey(req, res, correlationId)) return;

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const result = await createBhojanosLead(db, options.fieldValue, body, {
      correlationId,
      log: options.log,
      onLeadCreated: options.onLeadCreated,
    });
    return res.status(result.status).json(result.body);
  });

  // 2. Sarvam Samvaad End-of-Call Webhook Adapter (handles snake_case + conditional consent skipping)
  app.post('/api/public/leads/samvaad-webhook', leadRateLimiter, async (req: Request, res: Response) => {
    const correlationId = (req.headers['x-correlation-id'] as string | undefined) || `samvaad-${randomUUID()}`;
    res.setHeader('x-correlation-id', correlationId);

    if (!verifyApiKey(req, res, correlationId)) return;

    const raw = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const mapped = mapSamvaadVariablesToLeadPayload(raw);

    if (mapped.contactConsent !== 'GRANTED') {
      options.log?.('info', 'Samvaad interaction skipped (consent not granted)', {
        correlationId,
        consentStatus: mapped.contactConsent,
        interactionId: mapped.interactionId ?? null,
      });
      return res.status(200).json({
        success: true,
        skipped: true,
        leadCreated: false,
        reason: mapped.contactConsent === 'DECLINED' ? 'CONSENT_DECLINED' : 'CONSENT_NOT_GRANTED',
      });
    }

    if (!normalizeMobileNumber(mapped.mobileNumber)) {
      options.log?.('info', 'Samvaad interaction skipped (missing or invalid mobile number)', {
        correlationId,
        interactionId: mapped.interactionId ?? null,
      });
      return res.status(200).json({
        success: true,
        skipped: true,
        leadCreated: false,
        reason: 'INVALID_OR_MISSING_MOBILE',
      });
    }

    const result = await createBhojanosLead(
      db,
      options.fieldValue,
      mapped as unknown as Record<string, unknown>,
      { correlationId, log: options.log, onLeadCreated: options.onLeadCreated },
    );

    if (
      result.status === 409 &&
      result.body.duplicate === true &&
      typeof result.body.leadId === 'string' &&
      (mapped.automatedVoiceCallConsent === 'GRANTED' ||
        mapped.automatedVoiceCallConsent === 'REVOKED')
    ) {
      const existingLeadId = result.body.leadId;
      const existingRef = db.collection('salesPipeline').doc(existingLeadId);
      const nowIso = new Date().toISOString();
      const consentPatch: Record<string, unknown> = {
        automatedVoiceCallConsent: mapped.automatedVoiceCallConsent,
        automatedVoiceCallConsentAt: nowIso,
        automatedVoiceCallConsentSource: mapped.automatedVoiceCallConsentSource ?? 'inbound_voice',
        automatedVoiceCallConsentTextVersion: mapped.automatedVoiceCallConsentTextVersion,
        automatedVoiceCallPurpose: mapped.automatedVoiceCallPurpose,
        automatedVoiceCallConsentEvidence: mapped.automatedVoiceCallConsentEvidence ?? null,
        updatedAt: options.fieldValue.serverTimestamp(),
      };
      if (mapped.automatedVoiceCallConsent === 'REVOKED') {
        consentPatch.doNotCall = true;
      }
      if (typeof existingRef.set === 'function') {
        await existingRef.set(consentPatch, { merge: true });
      }
      if (options.onLeadUpdated) {
        void Promise.resolve(options.onLeadUpdated(existingLeadId)).catch((err: unknown) => {
          options.log?.('warn', 'onLeadUpdated hook failed (non-blocking)', {
            correlationId,
            leadId: existingLeadId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }

    return res.status(result.status).json(result.body);
  });

  // 3. Website "Talk to BhojanOS" Server-Side Lead Submission (no secret exposed in client JS)
  app.post('/api/public/samvaad/complete', leadRateLimiter, async (req: Request, res: Response) => {
    const correlationId = (req.headers['x-correlation-id'] as string | undefined) || `web-${randomUUID()}`;
    res.setHeader('x-correlation-id', correlationId);

    const raw = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const consent = evaluateExplicitConsent(raw.contactConsent);
    if (consent !== 'GRANTED') {
      return res.status(400).json({
        success: false,
        leadCreated: false,
        error: 'Explicit contactConsent=GRANTED is required.',
      });
    }

    const websitePayload: Record<string, unknown> = {
      ...raw,
      contactConsent: 'GRANTED',
      source: 'bhojanos_website',
      channel: trimString(raw.channel, 64) ?? 'web_voice',
    };

    const result = await createBhojanosLead(db, options.fieldValue, websitePayload, {
      correlationId,
      log: options.log,
      onLeadCreated: options.onLeadCreated,
    });
    return res.status(result.status).json(result.body);
  });

  // 4. Anonymous Website & Assistant Funnel Analytics (never creates salesPipeline leads)
  app.post('/api/public/analytics/lead-funnel', leadRateLimiter, async (req: Request, res: Response) => {
    const raw = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const event = typeof raw.event === 'string' ? raw.event.trim() : '';
    if (!VALID_FUNNEL_EVENTS.has(event)) {
      return res.status(400).json({ success: false, error: 'Unsupported funnel event.' });
    }

    try {
      const ref = db.collection('platform_analytics').doc('lead_funnel');
      if (typeof ref.set === 'function') {
        await ref.set(
          {
            [event]: options.fieldValue.increment(1),
            updatedAt: options.fieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      return res.status(202).json({ success: true, recorded: event });
    } catch {
      return res.status(202).json({ success: true, recorded: event, deferred: true });
    }
  });

  // 5. Protected Super Admin Lead Management (status progression, assignee, notes, tenant conversion link)
  if (options.requireSuperadmin) {
    app.patch(
      '/api/platform/leads/:leadId',
      options.requireSuperadmin,
      async (req: Request, res: Response) => {
        const leadId = String(req.params.leadId || '').trim();
        if (!leadId) {
          return res.status(400).json({ success: false, error: 'leadId is required.' });
        }

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const patch: Record<string, unknown> = {
          updatedAt: options.fieldValue.serverTimestamp(),
        };

        const rawStatus = trimString(body.status, 32)?.toUpperCase();
        if (rawStatus) {
          if (!LEAD_STATUS_TO_STAGE[rawStatus]) {
            return res.status(400).json({
              success: false,
              error: `Invalid status. Allowed: ${Object.keys(LEAD_STATUS_TO_STAGE).join(', ')}`,
            });
          }
          patch.status = rawStatus;
          patch.stage = LEAD_STATUS_TO_STAGE[rawStatus];
        } else if (typeof body.stage === 'string' && body.stage.trim()) {
          const cleanStage = body.stage.trim().toLowerCase();
          patch.stage = cleanStage;
          patch.status = cleanStage.toUpperCase();
        }

        if (body.assignedTo !== undefined) {
          patch.assignedTo = trimString(body.assignedTo, 120) ?? null;
        }
        if (body.followUpNotes !== undefined) {
          patch.followUpNotes = trimString(body.followUpNotes, 2000) ?? null;
        }
        if (body.nextFollowUpAt !== undefined) {
          patch.nextFollowUpAt = trimString(body.nextFollowUpAt, 64) ?? null;
        }
        if (body.convertedTenantId !== undefined) {
          patch.convertedTenantId = trimString(body.convertedTenantId, 128) ?? null;
        }

        try {
          const ref = db.collection('salesPipeline').doc(leadId);
          const snap = await ref.get();
          if (!snap.exists) {
            return res.status(404).json({ success: false, error: 'Lead not found.' });
          }
          await ref.set(patch, { merge: true });
          return res.json({ success: true, leadId, ...patch, updatedAt: new Date().toISOString() });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Failed to update lead';
          return res.status(500).json({ success: false, error: msg });
        }
      },
    );
  }
}
