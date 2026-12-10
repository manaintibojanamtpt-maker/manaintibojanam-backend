import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import { createHash, randomUUID } from 'crypto';
import { normalizeMobileNumber } from './bhojanosLeadRoutes.js';
import { AUTOMATED_VOICE_CALL_PURPOSE } from '../../src/components/marketing/samvaadLeadFlow.js';

export type OutboundCallJobStatus =
  | 'PENDING'
  | 'QUEUED'
  | 'CALLING'
  | 'COMPLETED'
  | 'NO_ANSWER'
  | 'BUSY'
  | 'FAILED'
  | 'CALLBACK_REQUESTED'
  | 'HUMAN_HANDOFF'
  | 'DO_NOT_CALL'
  | 'CANCELLED';

export interface OutboundCallJobRecord {
  jobId: string;
  leadId: string;
  tenantId: string | null;
  customerPhone: string;
  customerName: string;
  consentStatus: 'GRANTED' | 'DECLINED' | 'NOT_ASKED' | 'REVOKED';
  consentSource: string | null;
  consentTimestamp: string | null;
  consentTextVersion: string | null;
  callPurpose: string;
  status: OutboundCallJobStatus;
  sarvamAttemptId: string | null;
  interactionId: string | null;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  nextAttemptAtMs: number;
  leaseOwner: string | null;
  leaseExpiresAtMs: number;
  lastError: string | null;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface OutboundQueueConfig {
  callWindowStartHourIst: number;
  callWindowEndHourIst: number;
  maxAttempts: number;
  leaseTtlMs: number;
  retryDelaysMs: number[];
}

export function getOutboundQueueConfig(
  env: Record<string, string | undefined> = process.env,
): OutboundQueueConfig {
  const start = Number(env.OUTBOUND_CALL_WINDOW_START_HOUR ?? 9);
  const end = Number(env.OUTBOUND_CALL_WINDOW_END_HOUR ?? 18);
  const maxAttempts = Number(env.OUTBOUND_MAX_ATTEMPTS ?? 3);
  return {
    callWindowStartHourIst: Number.isFinite(start) && start >= 0 && start <= 23 ? start : 9,
    callWindowEndHourIst: Number.isFinite(end) && end >= 1 && end <= 24 ? end : 18,
    maxAttempts: Number.isFinite(maxAttempts) && maxAttempts >= 1 ? maxAttempts : 3,
    leaseTtlMs: 2 * 60 * 1000,
    retryDelaysMs: [5 * 60 * 1000, 30 * 60 * 1000, 120 * 60 * 1000],
  };
}

export function buildOutboundJobId(leadId: string, callPurpose = AUTOMATED_VOICE_CALL_PURPOSE): string {
  const hash = createHash('sha256').update(`${leadId}::${callPurpose}`).digest('hex').slice(0, 24);
  return `job_${hash}`;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function isWithinIstCallingWindow(
  nowMs: number,
  startHourIst = 9,
  endHourIst = 18,
): boolean {
  const istDate = new Date(nowMs + IST_OFFSET_MS);
  const hour = istDate.getUTCHours();
  return hour >= startHourIst && hour < endHourIst;
}

export function computeNextAllowedCallMs(
  fromMs: number,
  startHourIst = 9,
  endHourIst = 18,
): number {
  if (isWithinIstCallingWindow(fromMs, startHourIst, endHourIst)) {
    return fromMs;
  }
  const istNow = new Date(fromMs + IST_OFFSET_MS);
  const hour = istNow.getUTCHours();
  const nextIst = new Date(istNow.getTime());
  nextIst.setUTCHours(startHourIst, 0, 0, 0);
  if (hour >= endHourIst) {
    nextIst.setUTCDate(nextIst.getUTCDate() + 1);
  }
  return nextIst.getTime() - IST_OFFSET_MS;
}

export interface EligibilityResult {
  eligible: boolean;
  reason?: string;
  normalizedPhone?: string;
}

export function evaluateOutboundCallEligibility(
  lead: Record<string, unknown>,
  nowMs = Date.now(),
  config: OutboundQueueConfig = getOutboundQueueConfig(),
): EligibilityResult {
  if (lead.doNotCall === true || String(lead.outboundCallStatus || '').toUpperCase() === 'DO_NOT_CALL') {
    return { eligible: false, reason: 'DO_NOT_CALL' };
  }

  const autoConsent = String(lead.automatedVoiceCallConsent || '').trim().toUpperCase();
  if (autoConsent !== 'GRANTED') {
    return {
      eligible: false,
      reason: autoConsent === 'REVOKED' ? 'CONSENT_REVOKED' : 'MISSING_AUTOMATED_VOICE_CONSENT',
    };
  }

  const leadStatus = String(lead.status || 'NEW').trim().toUpperCase();
  if (['LOST', 'NOT_QUALIFIED', 'CONVERTED'].includes(leadStatus)) {
    return { eligible: false, reason: `INELIGIBLE_LEAD_STATUS_${leadStatus}` };
  }

  const rawPhone =
    (typeof lead.mobileNumber === 'string' && lead.mobileNumber) ||
    (typeof lead.phone === 'string' && lead.phone) ||
    (typeof (lead.contact as Record<string, unknown> | undefined)?.phone === 'string' &&
      ((lead.contact as Record<string, unknown>).phone as string)) ||
    '';
  const normalizedPhone = normalizeMobileNumber(rawPhone);
  if (!normalizedPhone) {
    return { eligible: false, reason: 'INVALID_PHONE_NUMBER' };
  }

  const attemptCount = typeof lead.outboundAttemptCount === 'number' ? lead.outboundAttemptCount : 0;
  if (attemptCount >= config.maxAttempts) {
    return { eligible: false, reason: 'MAX_ATTEMPTS_REACHED' };
  }

  void nowMs;
  return { eligible: true, normalizedPhone };
}

export async function enqueueOutboundCallJobIfEligible(
  db: Firestore,
  fieldValue: typeof FieldValue,
  lead: Record<string, unknown>,
  options?: {
    callPurpose?: string;
    nowMs?: number;
    config?: OutboundQueueConfig;
    log?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
  },
): Promise<{ enqueued: boolean; duplicate?: boolean; jobId?: string; status?: OutboundCallJobStatus; reason?: string }> {
  const nowMs = options?.nowMs ?? Date.now();
  const config = options?.config ?? getOutboundQueueConfig();
  const leadId = typeof lead.leadId === 'string' ? lead.leadId.trim() : '';
  if (!leadId) {
    return { enqueued: false, reason: 'MISSING_LEAD_ID' };
  }

  const eligibility = evaluateOutboundCallEligibility(lead, nowMs, config);
  if (!eligibility.eligible || !eligibility.normalizedPhone) {
    return { enqueued: false, reason: eligibility.reason || 'INELIGIBLE' };
  }

  const callPurpose = options?.callPurpose || String(lead.automatedVoiceCallPurpose || AUTOMATED_VOICE_CALL_PURPOSE);
  const jobId = buildOutboundJobId(leadId, callPurpose);
  const withinWindow = isWithinIstCallingWindow(
    nowMs,
    config.callWindowStartHourIst,
    config.callWindowEndHourIst,
  );
  const nextAttemptAtMs = computeNextAllowedCallMs(
    nowMs,
    config.callWindowStartHourIst,
    config.callWindowEndHourIst,
  );
  const initialStatus: OutboundCallJobStatus = withinWindow ? 'QUEUED' : 'PENDING';

  const jobDoc: OutboundCallJobRecord = {
    jobId,
    leadId,
    tenantId: typeof lead.tenantId === 'string' ? lead.tenantId : null,
    customerPhone: eligibility.normalizedPhone,
    customerName: typeof lead.customerName === 'string' ? lead.customerName : 'Customer',
    consentStatus: 'GRANTED',
    consentSource: typeof lead.automatedVoiceCallConsentSource === 'string' ? lead.automatedVoiceCallConsentSource : null,
    consentTimestamp: typeof lead.automatedVoiceCallConsentAt === 'string' ? lead.automatedVoiceCallConsentAt : null,
    consentTextVersion:
      typeof lead.automatedVoiceCallConsentTextVersion === 'string'
        ? lead.automatedVoiceCallConsentTextVersion
        : null,
    callPurpose,
    status: initialStatus,
    sarvamAttemptId: null,
    interactionId: typeof lead.interactionId === 'string' ? lead.interactionId : null,
    attemptCount: 0,
    maxAttempts: config.maxAttempts,
    nextAttemptAt: new Date(nextAttemptAtMs).toISOString(),
    nextAttemptAtMs,
    leaseOwner: null,
    leaseExpiresAtMs: 0,
    lastError: null,
    createdAt: fieldValue.serverTimestamp(),
    updatedAt: fieldValue.serverTimestamp(),
  };

  const jobRef = db.collection('outboundCallJobs').doc(jobId);
  const leadRef = db.collection('salesPipeline').doc(leadId);

  let created = false;
  if (typeof (db as any).runTransaction === 'function') {
    created = await db.runTransaction(async (tx) => {
      const existing = await tx.get(jobRef);
      if (existing.exists) {
        return false;
      }
      tx.set(jobRef, jobDoc);
      tx.set(
        leadRef,
        {
          outboundJobId: jobId,
          outboundCallStatus: initialStatus,
          outboundAttemptCount: 0,
          updatedAt: fieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      return true;
    });
  } else {
    const existing = await jobRef.get();
    if (!existing.exists) {
      if (typeof jobRef.create === 'function') {
        await jobRef.create(jobDoc);
      } else {
        await jobRef.set(jobDoc);
      }
      if (typeof leadRef.set === 'function') {
        await leadRef.set(
          {
            outboundJobId: jobId,
            outboundCallStatus: initialStatus,
            outboundAttemptCount: 0,
            updatedAt: fieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      created = true;
    }
  }

  if (!created) {
    return { enqueued: false, duplicate: true, jobId, reason: 'JOB_ALREADY_EXISTS' };
  }

  options?.log?.('info', 'Enqueued automated outbound AI qualification job', {
    jobId,
    leadId,
    status: initialStatus,
  });

  return { enqueued: true, jobId, status: initialStatus };
}

export interface DispatchAttemptResult {
  ok: boolean;
  attemptId?: string;
  error?: string;
  retryable?: boolean;
  missingConfig?: boolean;
}

export async function processDueOutboundCallJobs(
  db: Firestore,
  fieldValue: typeof FieldValue,
  options: {
    dispatchCall: (params: {
      job: OutboundCallJobRecord;
      lead: Record<string, unknown>;
    }) => Promise<DispatchAttemptResult>;
    nowFn?: () => number;
    workerId?: string;
    limit?: number;
    config?: OutboundQueueConfig;
    log?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
  },
): Promise<{ processed: number; initiated: number; deferred: number; failed: number }> {
  const nowFn = options.nowFn ?? (() => Date.now());
  const nowMs = nowFn();
  const config = options.config ?? getOutboundQueueConfig();
  const workerId = options.workerId || `worker_${randomUUID().slice(0, 8)}`;
  const limit = options.limit ?? 10;

  if (!isWithinIstCallingWindow(nowMs, config.callWindowStartHourIst, config.callWindowEndHourIst)) {
    return { processed: 0, initiated: 0, deferred: 0, failed: 0 };
  }

  const jobsCol = db.collection('outboundCallJobs');
  const snap = await jobsCol.where('status', 'in', ['PENDING', 'QUEUED']).limit(limit).get();

  let processed = 0;
  let initiated = 0;
  let deferred = 0;
  let failed = 0;

  for (const docSnap of snap.docs) {
    const jobId = docSnap.id;
    const jobRef = jobsCol.doc(jobId);

    // Acquire exclusive worker lease inside transaction (return value is retry-safe)
    let leasedJob: OutboundCallJobRecord | null = null;
    if (typeof (db as any).runTransaction === 'function') {
      leasedJob = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(jobRef);
        if (!fresh.exists) return null;
        const data = fresh.data() as OutboundCallJobRecord;
        if (data.status !== 'PENDING' && data.status !== 'QUEUED') return null;
        if ((data.nextAttemptAtMs || 0) > nowMs) return null;
        if (data.leaseOwner && (data.leaseExpiresAtMs || 0) > nowMs) return null;
        tx.update(jobRef, {
          leaseOwner: workerId,
          leaseExpiresAtMs: nowMs + config.leaseTtlMs,
          updatedAt: fieldValue.serverTimestamp(),
        });
        return data;
      });
    } else {
      const data = docSnap.data() as OutboundCallJobRecord;
      if (
        (data.status === 'PENDING' || data.status === 'QUEUED') &&
        (data.nextAttemptAtMs || 0) <= nowMs &&
        (!data.leaseOwner || (data.leaseExpiresAtMs || 0) <= nowMs)
      ) {
        await jobRef.update({
          leaseOwner: workerId,
          leaseExpiresAtMs: nowMs + config.leaseTtlMs,
          updatedAt: fieldValue.serverTimestamp(),
        });
        leasedJob = data;
      }
    }

    if (!leasedJob) continue;
    processed += 1;

    const currentJob = leasedJob as OutboundCallJobRecord;
    const leadRef = db.collection('salesPipeline').doc(currentJob.leadId);
    const leadSnap = await leadRef.get();
    if (!leadSnap.exists) {
      await jobRef.update({
        status: 'CANCELLED',
        lastError: 'Referenced lead no longer exists.',
        leaseOwner: null,
        leaseExpiresAtMs: 0,
        updatedAt: fieldValue.serverTimestamp(),
      });
      failed += 1;
      continue;
    }

    const leadData = (leadSnap.data() ?? {}) as Record<string, unknown>;
    const eligibility = evaluateOutboundCallEligibility(
      { ...leadData, outboundAttemptCount: currentJob.attemptCount },
      nowMs,
      config,
    );
    if (!eligibility.eligible) {
      const suppressedStatus: OutboundCallJobStatus =
        eligibility.reason === 'DO_NOT_CALL' || eligibility.reason === 'CONSENT_REVOKED'
          ? 'DO_NOT_CALL'
          : 'CANCELLED';
      await jobRef.update({
        status: suppressedStatus,
        lastError: eligibility.reason || 'INELIGIBLE',
        leaseOwner: null,
        leaseExpiresAtMs: 0,
        updatedAt: fieldValue.serverTimestamp(),
      });
      await leadRef.set(
        {
          outboundCallStatus: suppressedStatus,
          updatedAt: fieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      deferred += 1;
      continue;
    }

    const result = await options.dispatchCall({ job: currentJob, lead: leadData });
    if (result.ok && result.attemptId) {
      const nextCount = currentJob.attemptCount + 1;
      await jobRef.update({
        status: 'CALLING',
        sarvamAttemptId: result.attemptId,
        attemptCount: nextCount,
        leaseOwner: null,
        leaseExpiresAtMs: 0,
        lastError: null,
        updatedAt: fieldValue.serverTimestamp(),
      });
      await leadRef.set(
        {
          outboundCallStatus: 'CALLING',
          callStatus: 'INITIATED',
          lastOutboundAttemptId: result.attemptId,
          lastOutboundAttemptAtMs: nowMs,
          outboundAttemptCount: nextCount,
          updatedAt: fieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      initiated += 1;
    } else {
      const nextCount = result.missingConfig ? currentJob.attemptCount : currentJob.attemptCount + 1;
      const exhausted = !result.missingConfig && (!result.retryable || nextCount >= currentJob.maxAttempts);
      const delayMs =
        config.retryDelaysMs[Math.min(nextCount, config.retryDelaysMs.length - 1)] ?? 15 * 60 * 1000;
      const retryAtMs = computeNextAllowedCallMs(
        nowMs + delayMs,
        config.callWindowStartHourIst,
        config.callWindowEndHourIst,
      );
      const nextStatus: OutboundCallJobStatus = exhausted ? 'FAILED' : 'PENDING';
      await jobRef.update({
        status: nextStatus,
        attemptCount: nextCount,
        nextAttemptAtMs: retryAtMs,
        nextAttemptAt: new Date(retryAtMs).toISOString(),
        lastError: result.error || 'Outbound dispatch failed.',
        leaseOwner: null,
        leaseExpiresAtMs: 0,
        updatedAt: fieldValue.serverTimestamp(),
      });
      await leadRef.set(
        {
          outboundCallStatus: nextStatus,
          outboundAttemptCount: nextCount,
          failureReason: result.error || 'Outbound dispatch failed.',
          updatedAt: fieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      if (exhausted) failed += 1;
      else deferred += 1;
    }
  }

  return { processed, initiated, deferred, failed };
}

export async function reconcileOutboundJobFromWebhook(
  db: Firestore,
  fieldValue: typeof FieldValue,
  params: {
    leadId: string;
    attemptId: string;
    interactionId: string | null;
    callStatus: string;
    doNotCallRequested: boolean | null;
    humanAssistanceRequested: boolean | null;
    followUpRequested: boolean | null;
    preferredContactTime: string | null;
    failureReason: string | null;
    nowMs?: number;
    config?: OutboundQueueConfig;
  },
): Promise<{ finalJobStatus: OutboundCallJobStatus }> {
  const nowMs = params.nowMs ?? Date.now();
  const config = params.config ?? getOutboundQueueConfig();

  let finalJobStatus: OutboundCallJobStatus = 'COMPLETED';
  let scheduleRetry = false;

  if (params.doNotCallRequested === true) {
    finalJobStatus = 'DO_NOT_CALL';
  } else if (params.humanAssistanceRequested === true) {
    finalJobStatus = 'HUMAN_HANDOFF';
  } else if (params.followUpRequested === true || Boolean(params.preferredContactTime)) {
    finalJobStatus = 'CALLBACK_REQUESTED';
  } else if (params.callStatus === 'NO_ANSWER') {
    finalJobStatus = 'NO_ANSWER';
    scheduleRetry = true;
  } else if (params.callStatus === 'BUSY') {
    finalJobStatus = 'BUSY';
    scheduleRetry = true;
  } else if (params.callStatus === 'FAILED') {
    finalJobStatus = 'FAILED';
    const reasonLower = (params.failureReason || '').toLowerCase();
    const isWrongNumber =
      reasonLower.includes('invalid') ||
      reasonLower.includes('wrong number') ||
      reasonLower.includes('unallocated');
    scheduleRetry = !isWrongNumber;
  } else if (params.callStatus === 'CANCELLED') {
    finalJobStatus = 'CANCELLED';
  } else {
    finalJobStatus = 'COMPLETED';
  }

  const jobsCol = db.collection('outboundCallJobs');
  if (typeof (jobsCol as any).where !== 'function') {
    return { finalJobStatus };
  }

  const snap = await jobsCol
    .where('leadId', '==', params.leadId)
    .limit(5)
    .get();

  for (const docSnap of snap.docs) {
    const data = docSnap.data() as OutboundCallJobRecord;
    const attemptCount = typeof data.attemptCount === 'number' ? data.attemptCount : 1;
    const canRetry = scheduleRetry && attemptCount < (data.maxAttempts || config.maxAttempts);
    const delayMs =
      config.retryDelaysMs[Math.min(attemptCount, config.retryDelaysMs.length - 1)] ?? 30 * 60 * 1000;
    const retryAtMs = computeNextAllowedCallMs(
      nowMs + delayMs,
      config.callWindowStartHourIst,
      config.callWindowEndHourIst,
    );

    await docSnap.ref.update({
      status: canRetry ? 'PENDING' : finalJobStatus,
      sarvamAttemptId: params.attemptId,
      interactionId: params.interactionId ?? data.interactionId ?? null,
      lastError: params.failureReason ?? null,
      nextAttemptAtMs: canRetry ? retryAtMs : data.nextAttemptAtMs,
      nextAttemptAt: canRetry ? new Date(retryAtMs).toISOString() : data.nextAttemptAt,
      leaseOwner: null,
      leaseExpiresAtMs: 0,
      updatedAt: fieldValue.serverTimestamp(),
    });
  }

  return { finalJobStatus };
}

export async function reEvaluateAndEnqueueOutboundJob(
  db: Firestore,
  fieldValue: typeof FieldValue,
  leadId: string,
  options?: {
    nowMs?: number;
    config?: OutboundQueueConfig;
    onJobQueued?: () => Promise<void> | void;
    log?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
  },
): Promise<{ enqueued: boolean; cancelled?: boolean; duplicate?: boolean; jobId?: string; status?: OutboundCallJobStatus; reason?: string }> {
  const cleanLeadId = leadId.trim();
  if (!cleanLeadId) return { enqueued: false, reason: 'MISSING_LEAD_ID' };

  const leadRef = db.collection('salesPipeline').doc(cleanLeadId);
  const leadSnap = await leadRef.get();
  if (!leadSnap.exists) return { enqueued: false, reason: 'LEAD_NOT_FOUND' };

  const leadData = {
    leadId: cleanLeadId,
    ...(leadSnap.data() ?? {}),
  } as Record<string, unknown>;

  const autoConsent = String(leadData.automatedVoiceCallConsent || '').trim().toUpperCase();
  if (leadData.doNotCall === true || autoConsent === 'REVOKED') {
    const jobsCol = db.collection('outboundCallJobs');
    if (typeof (jobsCol as any).where === 'function') {
      const snap = await jobsCol.where('leadId', '==', cleanLeadId).limit(10).get();
      for (const docSnap of snap.docs) {
        const jobData = docSnap.data() as OutboundCallJobRecord;
        if (jobData.status === 'PENDING' || jobData.status === 'QUEUED') {
          await docSnap.ref.update({
            status: 'DO_NOT_CALL',
            consentStatus: 'REVOKED',
            lastError: 'Consent revoked or DO_NOT_CALL enabled.',
            leaseOwner: null,
            leaseExpiresAtMs: 0,
            updatedAt: fieldValue.serverTimestamp(),
          });
        }
      }
    }
    if (typeof leadRef.set === 'function') {
      await leadRef.set(
        {
          outboundCallStatus: 'DO_NOT_CALL',
          updatedAt: fieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }
    return { enqueued: false, cancelled: true, reason: 'DO_NOT_CALL_OR_REVOKED' };
  }

  const res = await enqueueOutboundCallJobIfEligible(db, fieldValue, leadData, {
    nowMs: options?.nowMs,
    config: options?.config,
    log: options?.log,
  });
  if (res.enqueued && res.status === 'QUEUED' && options?.onJobQueued) {
    void Promise.resolve(options.onJobQueued()).catch((err: unknown) => {
      options?.log?.('warn', 'onJobQueued trigger failed (non-blocking)', {
        leadId: cleanLeadId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  return res;
}
