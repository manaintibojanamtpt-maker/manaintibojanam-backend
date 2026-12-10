import type { Express, Request, Response } from 'express';
import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import rateLimit from 'express-rate-limit';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import {
  buildDeterministicLeadId,
  createBhojanosLead,
  normalizeMobileNumber,
  type RequireSuperadminFn,
} from './bhojanosLeadRoutes.js';
import { mapSamvaadVariablesToLeadPayload } from './samvaadPayloadMapper.js';
import { parseSarvamOutboundVariables } from './sarvamOutboundAgentPrompt.js';
import {
  evaluateOutboundCallEligibility,
  processDueOutboundCallJobs,
  reconcileOutboundJobFromWebhook,
  type DispatchAttemptResult,
} from './outboundCallQueueService.js';

export const DEFAULT_SARVAM_VOICE_CONFIG = {
  orgId: '01a08039-1e39-7463-9122-ce4e92095a08',
  workspaceId: '01a08039-1e41-7470-8f4d-7b91353c80a0',
  agentId: 'BhojanOS-Sa-192e1674-7679',
  agentVersion: 1,
  connectionId: 'c0fb5950-67-4d7b6942-3421',
  agentPhoneNumber: '+918064271788',
  upstreamBaseUrl: 'https://apps.sarvam.ai',
} as const;

export interface SarvamVoiceAgentConfig {
  orgId: string;
  workspaceId: string;
  agentId: string;
  agentVersion: number;
  connectionId: string;
  agentPhoneNumber: string;
  upstreamBaseUrl: string;
  apiKey: string;
  webhookSigningSecret: string;
  webhookId: string;
  outboundWebhookToken?: string;
  outboundWebhookBaseUrl?: string;
}

export function getSarvamVoiceAgentConfig(
  env: Record<string, string | undefined> = process.env,
): SarvamVoiceAgentConfig {
  const versionRaw = Number(env.SARVAM_VOICE_AGENT_VERSION || DEFAULT_SARVAM_VOICE_CONFIG.agentVersion);
  return {
    orgId: (env.SARVAM_ORG_ID || DEFAULT_SARVAM_VOICE_CONFIG.orgId).trim(),
    workspaceId: (env.SARVAM_WORKSPACE_ID || DEFAULT_SARVAM_VOICE_CONFIG.workspaceId).trim(),
    agentId: (env.SARVAM_VOICE_AGENT_ID || DEFAULT_SARVAM_VOICE_CONFIG.agentId).trim(),
    agentVersion: Number.isFinite(versionRaw) && versionRaw > 0 ? versionRaw : 1,
    connectionId: (env.SARVAM_VOICE_CONNECTION_ID || DEFAULT_SARVAM_VOICE_CONFIG.connectionId).trim(),
    agentPhoneNumber: (
      env.SARVAM_VOICE_AGENT_PHONE_NUMBER || DEFAULT_SARVAM_VOICE_CONFIG.agentPhoneNumber
    ).trim(),
    upstreamBaseUrl: DEFAULT_SARVAM_VOICE_CONFIG.upstreamBaseUrl,
    apiKey: (env.SARVAM_VOICE_AGENTS_API_KEY || '').trim(),
    webhookSigningSecret: (env.SARVAM_VOICE_WEBHOOK_SIGNING_SECRET || '').trim(),
    webhookId: (env.SARVAM_VOICE_WEBHOOK_ID || '').trim(),
    outboundWebhookToken: (env.SARVAM_VOICE_OUTBOUND_WEBHOOK_TOKEN || '').trim(),
    outboundWebhookBaseUrl: (
      env.SARVAM_OUTBOUND_WEBHOOK_BASE_URL ||
      env.BACKEND_PUBLIC_URL ||
      'https://manaintibojanam-backend.onrender.com'
    )
      .trim()
      .replace(/\/+$/, ''),
  };
}

export function buildInboundDeploymentRequest(
  config: Pick<
    SarvamVoiceAgentConfig,
    'orgId' | 'workspaceId' | 'agentId' | 'agentVersion' | 'connectionId' | 'agentPhoneNumber' | 'webhookId'
  >,
  options?: {
    name?: string;
    description?: string;
    inboundConfig?: Record<string, unknown>;
    webhookId?: string;
  },
) {
  const endpoint = `${DEFAULT_SARVAM_VOICE_CONFIG.upstreamBaseUrl}/api/app-authoring/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/deployments`;
  const resolvedWebhookId = (options?.webhookId ?? config.webhookId ?? '').trim();

  const body: Record<string, unknown> = {
    name: options?.name || 'BhojanOS-Inbound-Sales',
    description: options?.description || 'BhojanOS 24/7 Sales and Onboarding.',
    app_id: config.agentId,
    app_version: config.agentVersion,
    connection_configs: [
      {
        connection_id: config.connectionId,
        phone_numbers: [config.agentPhoneNumber],
      },
    ],
  };

  // 24/7 schedule: omit inbound_config unless an explicit schedule is configured.
  if (options?.inboundConfig && Object.keys(options.inboundConfig).length > 0) {
    body.inbound_config = options.inboundConfig;
  }
  if (resolvedWebhookId) {
    body.webhook_config = {
      webhook_id: resolvedWebhookId,
      metadata: {
        source: 'sarvam_samvaad',
        channel: 'inbound_telephone',
      },
    };
  }

  return { endpoint, body };
}

export function buildSarvamWebhookRegistrationRequest(
  config: Pick<SarvamVoiceAgentConfig, 'orgId' | 'workspaceId'>,
  webhookUrl = 'https://manaintibojanam-backend.onrender.com/api/public/sarvam/voice-agent-webhook',
) {
  return {
    endpoint: `${DEFAULT_SARVAM_VOICE_CONFIG.upstreamBaseUrl}/api/scheduling/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/webhooks`,
    body: {
      name: 'BhojanOS Voice Agent Events',
      url: webhookUrl,
    },
  };
}

export function extractSarvamProviderError(
  parsed: Record<string, unknown>,
  fallbackMessage = 'Sarvam outbound call failed.',
): { message: string; details?: string; code?: string } {
  const errObj =
    parsed.error && typeof parsed.error === 'object'
      ? (parsed.error as Record<string, unknown>)
      : null;
  const errData =
    errObj?.data && typeof errObj.data === 'object'
      ? (errObj.data as Record<string, unknown>)
      : null;

  const baseMsg =
    (typeof parsed.error === 'string' && parsed.error.trim()) ||
    (typeof errObj?.message === 'string' && errObj.message.trim()) ||
    (typeof parsed.message === 'string' && parsed.message.trim()) ||
    fallbackMessage;

  const rawDetails =
    (typeof errData?.details === 'string' && errData.details.trim()) ||
    (typeof parsed.details === 'string' && parsed.details.trim()) ||
    (typeof parsed.detail === 'string' && parsed.detail.trim()) ||
    undefined;

  const code =
    (typeof errObj?.code === 'string' && errObj.code.trim()) ||
    (typeof parsed.code === 'string' && parsed.code.trim()) ||
    undefined;

  const message =
    rawDetails && !baseMsg.includes(rawDetails) ? `${baseMsg} (${rawDetails})` : baseMsg;

  return { message, details: rawDetails, code };
}

export function normalizeOutboundCallStatus(rawStatus: unknown): string {
  const s = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : '';
  if (!s) return 'COMPLETED';
  if (s === 'CONNECTED' || s === 'COMPLETED' || s === 'ANSWERED') return 'CONNECTED';
  if (s === 'NO_ANSWER' || s === 'UNANSWERED') return 'NO_ANSWER';
  if (s === 'BUSY') return 'BUSY';
  if (s === 'FAILED' || s === 'ERROR') return 'FAILED';
  if (s === 'CANCELLED' || s === 'CANCELED') return 'CANCELLED';
  return s;
}

function safeEqualToken(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function buildSarvamOutboundCallRequest(params: {
  config: Pick<
    SarvamVoiceAgentConfig,
    | 'orgId'
    | 'workspaceId'
    | 'agentId'
    | 'agentVersion'
    | 'connectionId'
    | 'agentPhoneNumber'
    | 'outboundWebhookToken'
    | 'outboundWebhookBaseUrl'
  >;
  userPhoneNumber: string;
  leadId: string;
}) {
  const { config, userPhoneNumber, leadId } = params;
  const endpoint = `${DEFAULT_SARVAM_VOICE_CONFIG.upstreamBaseUrl}/api/outbounds/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/outbounds`;
  const token = (config.outboundWebhookToken || '').trim();
  if (!token) {
    throw new Error('SARVAM_VOICE_OUTBOUND_WEBHOOK_TOKEN is required to build outbound webhook_config.url.');
  }
  const baseUrl = (
    config.outboundWebhookBaseUrl || 'https://manaintibojanam-backend.onrender.com'
  ).replace(/\/+$/, '');

  const body = {
    app_config: {
      app_id: config.agentId,
      app_version: config.agentVersion,
      connection_config: {
        connection_id: config.connectionId,
        agent_phone_number: config.agentPhoneNumber,
      },
    },
    user_config: {
      user_phone_number: userPhoneNumber,
    },
    webhook_config: {
      url: `${baseUrl}/api/public/sarvam/voice-agent-outbound-webhook/${encodeURIComponent(token)}`,
      metadata: {
        source: 'bhojanos',
        channel: 'outbound',
        leadId,
      },
    },
  };

  return { endpoint, body };
}

export async function dispatchSarvamOutboundCall(params: {
  config: SarvamVoiceAgentConfig;
  userPhoneNumber: string;
  leadId: string;
  fetchImpl?: typeof fetch;
}): Promise<DispatchAttemptResult> {
  const { config, userPhoneNumber, leadId, fetchImpl = fetch } = params;
  if (!config.apiKey) {
    return {
      ok: false,
      error: 'Sarvam Voice Agents API key is not configured on the server.',
      missingConfig: true,
    };
  }
  if (!(config.outboundWebhookToken || '').trim()) {
    return {
      ok: false,
      error: 'SARVAM_VOICE_OUTBOUND_WEBHOOK_TOKEN is not configured on the server.',
      missingConfig: true,
    };
  }
  if (!config.connectionId || !config.agentPhoneNumber || !config.agentId) {
    return {
      ok: false,
      error: 'Sarvam telephony connection, agent phone number, or agent ID is missing.',
      missingConfig: true,
    };
  }

  const outboundReq = buildSarvamOutboundCallRequest({
    config,
    userPhoneNumber,
    leadId,
  });

  try {
    const upstreamRes = await fetchImpl(outboundReq.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': config.apiKey,
      },
      body: JSON.stringify(outboundReq.body),
    });
    const rawText = await upstreamRes.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    if (!upstreamRes.ok) {
      const normalizedErr = extractSarvamProviderError(parsed);
      return {
        ok: false,
        error: normalizedErr.message,
        retryable: upstreamRes.status >= 500 || upstreamRes.status === 429,
      };
    }
    const attemptId =
      (typeof parsed.attempt_id === 'string' && parsed.attempt_id) ||
      (typeof parsed.id === 'string' && parsed.id) ||
      `att_${randomUUID()}`;
    return { ok: true, attemptId };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'Failed to connect to Sarvam Outbounds API.',
      retryable: true,
    };
  }
}

export interface WebhookSignatureCheckResult {
  valid: boolean;
  reason?: string;
}

export function verifySarvamWebhookSignature(params: {
  rawBody: Buffer | string | undefined;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secret: string;
  nowMs?: number;
  maxSkewSeconds?: number;
}): WebhookSignatureCheckResult {
  const {
    rawBody,
    timestampHeader,
    signatureHeader,
    secret,
    nowMs = Date.now(),
    maxSkewSeconds = 300,
  } = params;

  if (!secret) {
    return { valid: false, reason: 'WEBHOOK_SECRET_NOT_CONFIGURED' };
  }
  if (!rawBody || (typeof rawBody === 'string' && rawBody.length === 0) || (Buffer.isBuffer(rawBody) && rawBody.length === 0)) {
    return { valid: false, reason: 'EMPTY_RAW_BODY' };
  }
  if (!timestampHeader || !timestampHeader.trim()) {
    return { valid: false, reason: 'MISSING_TIMESTAMP' };
  }
  if (!signatureHeader || !signatureHeader.trim()) {
    return { valid: false, reason: 'MISSING_SIGNATURE' };
  }

  const parsedTs = Number(timestampHeader.trim());
  if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
    return { valid: false, reason: 'INVALID_TIMESTAMP' };
  }
  const timestampMs = parsedTs < 1e12 ? parsedTs * 1000 : parsedTs;
  const skewMs = Math.abs(nowMs - timestampMs);
  if (skewMs > maxSkewSeconds * 1000) {
    return { valid: false, reason: 'TIMESTAMP_EXPIRED' };
  }

  const provided = signatureHeader.trim();
  if (!provided.startsWith('sha256=')) {
    return { valid: false, reason: 'INVALID_SIGNATURE_FORMAT' };
  }

  const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const expectedHex = createHmac('sha256', secret)
    .update(`${timestampHeader.trim()}.${rawText}`)
    .digest('hex');
  const expected = `sha256=${expectedHex}`;

  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  return { valid: true };
}

export interface SarvamVoiceAgentRoutesOptions {
  config?: SarvamVoiceAgentConfig;
  fieldValue: typeof FieldValue;
  requireSuperadmin?: RequireSuperadminFn;
  onLeadCreated?: (leadDoc: Record<string, unknown>) => Promise<void> | void;
  onLeadUpdated?: (leadId: string) => Promise<void> | void;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  log?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

const OUTBOUND_COOLDOWN_MS = 10 * 60 * 1000;
const FAILED_CALL_STATUSES = new Set(['FAILED', 'NO_ANSWER', 'BUSY', 'CANCELLED', 'UNANSWERED']);

export function registerSarvamVoiceAgentRoutes(
  app: Express,
  db: Firestore,
  options: SarvamVoiceAgentRoutesOptions,
) {
  const getCfg = () => options.config ?? getSarvamVoiceAgentConfig();
  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  const nowFn = options.nowMs ?? (() => Date.now());

  const proxyRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many voice session requests. Please try again shortly.' },
  });

  // 1. Allowlisted Browser SDK Proxy (keeps SARVAM_VOICE_AGENTS_API_KEY strictly server-side)
  app.get(
    '/api/public/sarvam/app-runtime/orgs/:orgId/workspaces/:workspaceId/apps/:appId/url',
    proxyRateLimiter,
    async (req: Request, res: Response) => {
      const cfg = getCfg();
      const { orgId, workspaceId, appId } = req.params;

      if (orgId !== cfg.orgId || workspaceId !== cfg.workspaceId || appId !== cfg.agentId) {
        options.log?.('warn', 'Blocked non-allowlisted Sarvam app-runtime proxy request', {
          orgId,
          workspaceId,
          appId,
        });
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Target Sarvam org, workspace, or agent is not allowlisted.',
        });
      }

      if (!cfg.apiKey) {
        return res.status(503).json({
          success: false,
          error: 'Sarvam Voice Agents API key is not configured on the server.',
        });
      }

      const upstream = new URL(
        `${cfg.upstreamBaseUrl}/api/app-runtime/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/apps/${encodeURIComponent(appId)}/url`,
      );
      const allowedQueryKeys = [
        'interaction_type',
        'version',
        'user_identifier',
        'user_identifier_type',
      ] as const;
      for (const key of allowedQueryKeys) {
        const val = req.query[key];
        if (typeof val === 'string' && val.trim()) {
          upstream.searchParams.set(key, val.trim().slice(0, 128));
        }
      }

      try {
        const upstreamRes = await fetchImpl(upstream.toString(), {
          method: 'GET',
          headers: {
            'X-API-Key': cfg.apiKey,
          },
        });
        const text = await upstreamRes.text();
        res.status(upstreamRes.status);
        try {
          return res.json(JSON.parse(text));
        } catch {
          return res.send(text);
        }
      } catch (err: any) {
        options.log?.('error', 'Sarvam app-runtime proxy request failed', {
          error: err?.message,
        });
        return res.status(502).json({
          success: false,
          error: 'Unable to initialize Sarvam voice session right now.',
        });
      }
    },
  );

  // 2. Signed Webhook Receiver (Inbound + Outbound Completion Payloads)
  app.post('/api/public/sarvam/voice-agent-webhook', async (req: Request, res: Response) => {
    const cfg = getCfg();
    if (!cfg.webhookSigningSecret) {
      return res.status(503).json({
        success: false,
        error: 'Webhook signing secret is not configured.',
      });
    }

    const rawBody = (req as any).rawBody as Buffer | string | undefined;
    const verification = verifySarvamWebhookSignature({
      rawBody,
      timestampHeader: req.header('Sarvam-Timestamp') ?? req.header('sarvam-timestamp'),
      signatureHeader: req.header('Sarvam-Signature') ?? req.header('sarvam-signature'),
      secret: cfg.webhookSigningSecret,
      nowMs: nowFn(),
    });

    if (!verification.valid) {
      options.log?.('warn', 'Rejected invalid Sarvam voice webhook signature', {
        reason: verification.reason,
      });
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired Sarvam webhook signature.',
        reason: verification.reason,
      });
    }

    const payload = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const interactionId =
      typeof payload.interaction_id === 'string' && payload.interaction_id.trim()
        ? payload.interaction_id.trim()
        : null;
    const attemptId =
      typeof payload.attempt_id === 'string' && payload.attempt_id.trim()
        ? payload.attempt_id.trim()
        : null;
    const deploymentId =
      typeof payload.deployment_id === 'string' && payload.deployment_id.trim()
        ? payload.deployment_id.trim()
        : null;
    const callStatusRaw =
      typeof payload.status === 'string' && payload.status.trim()
        ? payload.status.trim().toUpperCase()
        : 'COMPLETED';
    const duration = typeof payload.duration === 'number' ? payload.duration : null;
    const failureReason =
      typeof payload.failure_reason === 'string' && payload.failure_reason.trim()
        ? payload.failure_reason.trim()
        : null;
    const transcript = payload.interaction_transcript ?? null;
    const webhookMeta =
      ((payload.webhook_config as Record<string, unknown> | undefined)?.metadata as
        | Record<string, unknown>
        | undefined) ??
      (payload.metadata as Record<string, unknown> | undefined) ??
      {};

    const isOutbound = Boolean(attemptId || webhookMeta.channel === 'outbound');
    const originChannel = isOutbound
      ? 'outbound_telephone'
      : deploymentId || payload.user_phone_number
        ? 'inbound_telephone'
        : 'web_voice';

    const linkedLeadId =
      typeof webhookMeta.leadId === 'string' && webhookMeta.leadId.trim()
        ? webhookMeta.leadId.trim()
        : null;

    // Update linked lead with call outcome (especially for outbound callbacks, including failed/unanswered)
    if (linkedLeadId) {
      try {
        const leadRef = db.collection('salesPipeline').doc(linkedLeadId);
        const leadSnap = await leadRef.get();
        if (leadSnap.exists) {
          const existing = (leadSnap.data() ?? {}) as Record<string, unknown>;
          const history = Array.isArray(existing.callbackHistory) ? [...existing.callbackHistory] : [];
          history.push({
            attemptId,
            interactionId,
            status: callStatusRaw,
            duration,
            failureReason,
            recordedAt: new Date(nowFn()).toISOString(),
          });
          await leadRef.update({
            callStatus: callStatusRaw,
            callDuration: duration,
            failureReason,
            lastOutboundAttemptId: attemptId ?? existing.lastOutboundAttemptId ?? null,
            interactionId: interactionId ?? existing.interactionId ?? null,
            interactionTranscript: transcript ?? existing.interactionTranscript ?? null,
            callbackHistory: history.slice(-20),
            updatedAt: options.fieldValue.serverTimestamp(),
          });
          return res.status(200).json({
            success: true,
            updatedLeadId: linkedLeadId,
            callStatus: callStatusRaw,
            leadCreated: false,
          });
        }
      } catch (err: any) {
        options.log?.('warn', 'Failed updating linked outbound lead from webhook', {
          linkedLeadId,
          error: err?.message,
        });
      }
    }

    // Record failed/unanswered calls without treating them as successful leads
    if (FAILED_CALL_STATUSES.has(callStatusRaw) || failureReason) {
      const eventId = `voice_evt_${attemptId || interactionId || randomUUID()}`;
      try {
        await db.collection('platform_voice_events').doc(eventId).set({
          eventId,
          attemptId,
          interactionId,
          deploymentId,
          channel: originChannel,
          status: callStatusRaw,
          duration,
          failureReason,
          recordedAt: options.fieldValue.serverTimestamp(),
        });
      } catch {
        // Best-effort audit log for non-lead failed calls
      }
      return res.status(200).json({
        success: true,
        callOutcomeRecorded: true,
        callStatus: callStatusRaw,
        leadCreated: false,
      });
    }

    const rawVars =
      (payload.final_agent_variables && typeof payload.final_agent_variables === 'object'
        ? (payload.final_agent_variables as Record<string, unknown>)
        : null) ??
      (payload.output_agent_variables && typeof payload.output_agent_variables === 'object'
        ? (payload.output_agent_variables as Record<string, unknown>)
        : null) ??
      (payload.output_variables && typeof payload.output_variables === 'object'
        ? (payload.output_variables as Record<string, unknown>)
        : {});

    const mapped = mapSamvaadVariablesToLeadPayload({
      ...payload,
      output_variables: rawVars,
      source: 'sarvam_samvaad',
      channel: originChannel,
    });

    if (mapped.contactConsent !== 'GRANTED') {
      return res.status(200).json({
        success: true,
        skipped: true,
        leadCreated: false,
        reason: mapped.contactConsent === 'DECLINED' ? 'CONSENT_DECLINED' : 'CONSENT_NOT_GRANTED',
      });
    }

    const resolvedMobile =
      normalizeMobileNumber(mapped.mobileNumber) ??
      normalizeMobileNumber(payload.user_phone_number);
    if (!resolvedMobile) {
      return res.status(200).json({
        success: true,
        skipped: true,
        leadCreated: false,
        reason: 'INVALID_OR_MISSING_MOBILE',
      });
    }

    // Idempotent check for duplicate interaction_id — enrich call metadata on retry
    if (interactionId) {
      const deterministicId = buildDeterministicLeadId(interactionId);
      const existingRef = db.collection('salesPipeline').doc(deterministicId);
      const existingSnap = await existingRef.get();
      if (existingSnap.exists) {
        const enrichPatch: Record<string, unknown> = {
          callStatus: callStatusRaw,
          callDuration: duration,
          updatedAt: options.fieldValue.serverTimestamp(),
        };
        if (deploymentId) enrichPatch.deploymentId = deploymentId;
        if (transcript !== null) enrichPatch.interactionTranscript = transcript;
        if (
          mapped.automatedVoiceCallConsent === 'GRANTED' ||
          mapped.automatedVoiceCallConsent === 'REVOKED'
        ) {
          enrichPatch.automatedVoiceCallConsent = mapped.automatedVoiceCallConsent;
          enrichPatch.automatedVoiceCallConsentAt = new Date(nowFn()).toISOString();
          enrichPatch.automatedVoiceCallConsentSource =
            mapped.automatedVoiceCallConsentSource ?? 'inbound_voice';
          enrichPatch.automatedVoiceCallConsentTextVersion =
            mapped.automatedVoiceCallConsentTextVersion;
          enrichPatch.automatedVoiceCallPurpose = mapped.automatedVoiceCallPurpose;
          enrichPatch.automatedVoiceCallConsentEvidence =
            mapped.automatedVoiceCallConsentEvidence ?? null;
          if (mapped.automatedVoiceCallConsent === 'REVOKED') {
            enrichPatch.doNotCall = true;
          }
        }
        if (typeof existingRef.update === 'function') {
          await existingRef.update(enrichPatch);
        }
        if (options.onLeadUpdated) {
          void Promise.resolve(options.onLeadUpdated(deterministicId)).catch((err: unknown) => {
            options.log?.('warn', 'onLeadUpdated hook failed (non-blocking)', {
              leadId: deterministicId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        return res.status(200).json({
          success: true,
          duplicate: true,
          leadId: deterministicId,
          leadCreated: false,
        });
      }
    }

    const result = await createBhojanosLead(
      db,
      options.fieldValue,
      {
        ...mapped,
        mobileNumber: resolvedMobile,
        interactionId: interactionId ?? undefined,
        source: 'sarvam_samvaad',
        channel: originChannel,
      } as unknown as Record<string, unknown>,
      {
        correlationId: `sarvam-${interactionId || randomUUID()}`,
        log: options.log,
        onLeadCreated: options.onLeadCreated,
      },
    );

    if (result.status === 201 && typeof (result.body as any)?.leadId === 'string') {
      const createdLeadId = (result.body as any).leadId as string;
      const docRef = db.collection('salesPipeline').doc(createdLeadId);
      if (typeof docRef.update === 'function') {
        await docRef.update({
          deploymentId,
          lastOutboundAttemptId: attemptId,
          callStatus: callStatusRaw,
          callDuration: duration,
          agentPhoneNumber: payload.agent_phone_number ?? null,
          interactionTranscript: transcript,
          updatedAt: options.fieldValue.serverTimestamp(),
        });
      }
    }

    return res.status(result.status).json(result.body);
  });

  // 2b. Dedicated Authenticated Instant Outbound Callback Receiver (webhook_config.url with high-entropy token)
  const outboundWebhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many outbound webhook callbacks.' },
  });

  app.post(
    '/api/public/sarvam/voice-agent-outbound-webhook/:token',
    outboundWebhookLimiter,
    async (req: Request, res: Response) => {
      const cfg = getCfg();
      const configuredToken = (cfg.outboundWebhookToken || '').trim();
      if (!configuredToken) {
        return res.status(503).json({
          success: false,
          error: 'Outbound webhook token is not configured on the server.',
        });
      }

      const providedToken = String(req.params.token || '').trim();
      if (!providedToken || !safeEqualToken(providedToken, configuredToken)) {
        options.log?.('warn', 'Rejected unauthorized Sarvam outbound webhook callback');
        return res.status(401).json({
          success: false,
          error: 'Unauthorized outbound webhook callback.',
        });
      }

      const payload = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
        string,
        unknown
      >;
      const attemptId =
        typeof payload.attempt_id === 'string' && payload.attempt_id.trim()
          ? payload.attempt_id.trim().slice(0, 128)
          : null;
      if (!attemptId) {
        return res.status(400).json({
          success: false,
          error: 'Invalid outbound callback payload: attempt_id is required.',
        });
      }

      const webhookMeta =
        ((payload.webhook_config as Record<string, unknown> | undefined)?.metadata as
          | Record<string, unknown>
          | undefined) ??
        (payload.metadata as Record<string, unknown> | undefined) ??
        {};
      const leadId =
        typeof webhookMeta.leadId === 'string' && webhookMeta.leadId.trim()
          ? webhookMeta.leadId.trim().slice(0, 128)
          : null;
      if (!leadId) {
        return res.status(400).json({
          success: false,
          error: 'Invalid outbound callback payload: webhook_config.metadata.leadId is required.',
        });
      }

      const leadRef = db.collection('salesPipeline').doc(leadId);
      const leadSnap = await leadRef.get();
      if (!leadSnap.exists) {
        return res.status(404).json({
          success: false,
          error: 'Referenced lead not found.',
          leadCreated: false,
        });
      }

      const normalizedStatus = normalizeOutboundCallStatus(payload.status);
      const duration = typeof payload.duration === 'number' ? payload.duration : null;
      const interactionId =
        typeof payload.interaction_id === 'string' && payload.interaction_id.trim()
          ? payload.interaction_id.trim().slice(0, 128)
          : null;
      const failureReason =
        typeof payload.failure_reason === 'string' && payload.failure_reason.trim()
          ? payload.failure_reason.trim().slice(0, 500)
          : null;
      const transcript = payload.interaction_transcript ?? null;
      const rawFinalVars =
        (payload.final_agent_variables && typeof payload.final_agent_variables === 'object'
          ? (payload.final_agent_variables as Record<string, unknown>)
          : null) ??
        (payload.output_agent_variables && typeof payload.output_agent_variables === 'object'
          ? (payload.output_agent_variables as Record<string, unknown>)
          : null) ??
        {};
      const parsedVars = parseSarvamOutboundVariables(rawFinalVars);

      const existing = (leadSnap.data() ?? {}) as Record<string, unknown>;
      const history = Array.isArray(existing.callbackHistory)
        ? [...(existing.callbackHistory as Record<string, unknown>[])]
        : [];

      const existingIdx = history.findIndex((item) => item?.attemptId === attemptId);
      if (existingIdx >= 0 && history[existingIdx]?.status === normalizedStatus) {
        return res.status(200).json({
          success: true,
          duplicate: true,
          leadId,
          attemptId,
          callStatus: normalizedStatus,
          leadCreated: false,
        });
      }

      const { finalJobStatus } = await reconcileOutboundJobFromWebhook(db, options.fieldValue, {
        leadId,
        attemptId,
        interactionId,
        callStatus: normalizedStatus,
        doNotCallRequested: parsedVars.doNotCallRequested,
        humanAssistanceRequested: parsedVars.humanAssistanceRequested,
        followUpRequested: parsedVars.followUpRequested,
        preferredContactTime: parsedVars.preferredContactTime,
        failureReason,
        nowMs: nowFn(),
      });

      const entry = {
        ...(existingIdx >= 0 ? history[existingIdx] : {}),
        attemptId,
        interactionId,
        status: normalizedStatus,
        finalJobStatus,
        duration,
        failureReason,
        recordedAt: new Date(nowFn()).toISOString(),
      };
      if (existingIdx >= 0) {
        history[existingIdx] = entry;
      } else {
        history.push(entry);
      }

      const leadPatch: Record<string, unknown> = {
        lastOutboundAttemptId: attemptId,
        interactionId: interactionId ?? existing.interactionId ?? null,
        callStatus: normalizedStatus,
        outboundCallStatus: finalJobStatus,
        callDuration: duration,
        failureReason,
        interactionTranscript: transcript ?? existing.interactionTranscript ?? null,
        callbackHistory: history.slice(-20),
        aiQualification: parsedVars,
        qualificationStatus: parsedVars.qualificationStatus ?? existing.qualificationStatus ?? null,
        callDisposition: parsedVars.callDisposition ?? existing.callDisposition ?? null,
        missingFields: parsedVars.missingFields,
        demoRequested: parsedVars.demoRequested ?? existing.demoRequested ?? null,
        preferredDemoDate: parsedVars.preferredDemoDate ?? existing.preferredDemoDate ?? null,
        humanHandoffRequired:
          parsedVars.humanAssistanceRequested === true
            ? true
            : Boolean(existing.humanHandoffRequired),
        updatedAt: options.fieldValue.serverTimestamp(),
      };

      if (parsedVars.summary) leadPatch.callSummary = parsedVars.summary;
      if (parsedVars.preferredContactTime) leadPatch.preferredContactTime = parsedVars.preferredContactTime;
      if (parsedVars.confirmedCustomerName) leadPatch.confirmedCustomerName = parsedVars.confirmedCustomerName;
      if (parsedVars.confirmedBusinessName) leadPatch.confirmedBusinessName = parsedVars.confirmedBusinessName;
      if (parsedVars.businessType) leadPatch.businessType = parsedVars.businessType;
      if (parsedVars.city) leadPatch.city = parsedVars.city;
      if (parsedVars.outletCount !== null) leadPatch.outletCount = parsedVars.outletCount;
      if (parsedVars.currentPOS) leadPatch.currentPos = parsedVars.currentPOS;
      if (parsedVars.primaryPainPoint) leadPatch.primaryPainPoint = parsedVars.primaryPainPoint;
      if (parsedVars.requiredFeatures.length > 0) {
        leadPatch.interestedFeatures = parsedVars.requiredFeatures;
      }

      if (parsedVars.doNotCallRequested === true) {
        leadPatch.doNotCall = true;
        leadPatch.automatedVoiceCallConsent = 'REVOKED';
        leadPatch.outboundCallStatus = 'DO_NOT_CALL';
      }

      await leadRef.update(leadPatch);

      return res.status(200).json({
        success: true,
        updatedLeadId: leadId,
        attemptId,
        callStatus: normalizedStatus,
        outboundCallStatus: leadPatch.outboundCallStatus,
        leadCreated: false,
      });
    },
  );

  // 3. Super Admin On-Demand Outbound Callback
  if (options.requireSuperadmin) {
    app.post(
      '/api/platform/leads/:leadId/outbound-call',
      options.requireSuperadmin,
      async (req: Request, res: Response) => {
        const cfg = getCfg();
        if (!cfg.apiKey) {
          return res.status(503).json({
            success: false,
            error: 'Sarvam Voice Agents API key is not configured on the server.',
          });
        }
        if (!(cfg.outboundWebhookToken || '').trim()) {
          return res.status(503).json({
            success: false,
            error: 'SARVAM_VOICE_OUTBOUND_WEBHOOK_TOKEN is not configured on the server.',
          });
        }

        const leadId = String(req.params.leadId || '').trim();
        if (!leadId) {
          return res.status(400).json({ success: false, error: 'leadId is required.' });
        }

        const leadRef = db.collection('salesPipeline').doc(leadId);
        const snap = await leadRef.get();
        if (!snap.exists) {
          return res.status(404).json({ success: false, error: 'Lead not found.' });
        }

        const lead = (snap.data() ?? {}) as Record<string, unknown>;
        const eligibility = evaluateOutboundCallEligibility(lead, nowFn());
        if (!eligibility.eligible || !eligibility.normalizedPhone) {
          const reason = eligibility.reason || 'INELIGIBLE';
          const msgMap: Record<string, string> = {
            DO_NOT_CALL: 'Outbound call denied: lead has opted out (DO_NOT_CALL).',
            CONSENT_REVOKED: 'Outbound call denied: automatedVoiceCallConsent has been revoked.',
            MISSING_AUTOMATED_VOICE_CONSENT:
              'Outbound call denied: explicit automatedVoiceCallConsent=GRANTED is required.',
            INVALID_PHONE_NUMBER: 'Lead does not have a valid mobile number.',
            MAX_ATTEMPTS_REACHED: 'Outbound call denied: maximum call attempts reached.',
          };
          return res.status(400).json({
            success: false,
            error: msgMap[reason] || `Outbound call denied: ${reason}`,
            reason,
          });
        }
        const normalizedMobile = eligibility.normalizedPhone;

        const lastAttemptAtMs =
          typeof lead.lastOutboundAttemptAtMs === 'number' ? lead.lastOutboundAttemptAtMs : 0;
        if (
          lead.callStatus === 'INITIATED' &&
          lastAttemptAtMs > 0 &&
          nowFn() - lastAttemptAtMs < OUTBOUND_COOLDOWN_MS
        ) {
          return res.status(409).json({
            success: false,
            error: 'An outbound callback attempt was already initiated recently for this lead.',
            attemptId: lead.lastOutboundAttemptId ?? null,
          });
        }

        const outboundReq = buildSarvamOutboundCallRequest({
          config: cfg,
          userPhoneNumber: normalizedMobile,
          leadId,
        });

        try {
          const upstreamRes = await fetchImpl(outboundReq.endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-API-Key': cfg.apiKey,
            },
            body: JSON.stringify(outboundReq.body),
          });
          const rawText = await upstreamRes.text();
          let parsed: Record<string, unknown> = {};
          try {
            parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
          } catch {
            parsed = {};
          }

          if (!upstreamRes.ok) {
            const normalizedErr = extractSarvamProviderError(parsed);
            return res.status(upstreamRes.status).json({
              success: false,
              error: normalizedErr.message,
              statusCode: upstreamRes.status,
              code: normalizedErr.code,
              details: normalizedErr.details,
              correlationId: (req as any).correlationId,
            });
          }

          const attemptId =
            (typeof parsed.attempt_id === 'string' && parsed.attempt_id) ||
            (typeof parsed.id === 'string' && parsed.id) ||
            `att_${randomUUID()}`;
          const history = Array.isArray(lead.callbackHistory) ? [...lead.callbackHistory] : [];
          const actorEmail = (req as any).user?.email || (req as any).user?.uid || 'superadmin';
          history.push({
            attemptId,
            status: 'INITIATED',
            initiatedAt: new Date(nowFn()).toISOString(),
            initiatedBy: actorEmail,
          });

          await leadRef.update({
            lastOutboundAttemptId: attemptId,
            lastOutboundAttemptAtMs: nowFn(),
            callStatus: 'INITIATED',
            callbackHistory: history.slice(-20),
            updatedAt: options.fieldValue.serverTimestamp(),
          });

          return res.status(200).json({
            success: true,
            leadId,
            attemptId,
            callStatus: 'INITIATED',
          });
        } catch (err: any) {
          options.log?.('error', 'Failed placing Sarvam outbound callback', {
            leadId,
            error: err?.message,
          });
          return res.status(502).json({
            success: false,
            error: 'Failed to connect to Sarvam Outbounds API.',
          });
        }
      },
    );

    app.post(
      '/api/platform/outbound-jobs/process',
      options.requireSuperadmin,
      async (_req: Request, res: Response) => {
        const cfg = getCfg();
        const stats = await processDueOutboundCallJobs(db, options.fieldValue, {
          nowFn,
          log: options.log,
          dispatchCall: async ({ job }) =>
            dispatchSarvamOutboundCall({
              config: cfg,
              userPhoneNumber: job.customerPhone,
              leadId: job.leadId,
              fetchImpl,
            }),
        });
        return res.status(200).json({ success: true, ...stats });
      },
    );
  }
}
