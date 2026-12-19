import { randomUUID } from 'node:crypto';
import type { IncidentCategory, IncidentLifecycleState, IncidentSeverityLevel } from './incidentClassifier.js';

export type RemediationLevel = 'LEVEL_0_OBSERVE' | 'LEVEL_1_AUTO' | 'LEVEL_2_APPROVAL' | 'LEVEL_3_CODE_REVIEW';

export type RemediationPlaybookId =
  | 'TRANSIENT_BACKOFF_RETRY'
  | 'FIRESTORE_CIRCUIT_COOLDOWN'
  | 'CACHE_ENTRY_INVALIDATE'
  | 'WORKER_RECONNECT_RECOVERY'
  | 'ESCALATE_MANUAL_APPROVAL';

export interface RemediationPolicy {
  playbookId: RemediationPlaybookId;
  level: RemediationLevel;
  categories: IncidentCategory[];
  maxAttempts: number;
  cooldownMs: number;
  verificationWindowMs: number;
  rollbackProcedure: string;
  description: string;
}

export interface RemediationAuditRecord {
  actionId: string;
  incidentId: string;
  fingerprint: string;
  category: IncidentCategory;
  severity: IncidentSeverityLevel;
  targetService: string;
  environment: 'production' | 'staging' | 'test' | 'development';
  policyName: RemediationPlaybookId;
  level: RemediationLevel;
  beforeState: Record<string, unknown>;
  actionResult: 'EXECUTED' | 'VERIFIED_RESOLVED' | 'PENDING_APPROVAL' | 'ESCALATED' | 'BLOCKED' | 'FAILED' | 'SKIPPED_OBSERVATION_ONLY';
  afterState: Record<string, unknown>;
  verificationResult: 'PASSED' | 'FAILED' | 'PENDING';
  rollbackProcedure: string;
  executedAt: string;
  initiatingMechanism: 'autonomous_policy_engine' | 'superadmin_manual';
  notes?: string;
}

export const APPROVED_REMEDIATION_POLICIES: RemediationPolicy[] = [
  {
    playbookId: 'TRANSIENT_BACKOFF_RETRY',
    level: 'LEVEL_1_AUTO',
    categories: ['TIMEOUT', 'NETWORK_FAILURE', 'AI_PROVIDER_FAILURE', 'VOICE_RECOGNITION_ERROR'],
    maxAttempts: 3,
    cooldownMs: 30_000,
    verificationWindowMs: 60_000,
    rollbackProcedure: 'Reset provider circuit state and revert to fallback response path.',
    description: 'Bounded exponential backoff + jitter retry for transient upstream API timeouts.',
  },
  {
    playbookId: 'FIRESTORE_CIRCUIT_COOLDOWN',
    level: 'LEVEL_1_AUTO',
    categories: ['FIRESTORE_ERROR'],
    maxAttempts: 2,
    cooldownMs: 60_000,
    verificationWindowMs: 120_000,
    rollbackProcedure: 'Disable circuit backoff override via superadmin ops control.',
    description: 'Engage bounded Firestore quota/index fallback and verify read-path recovery.',
  },
  {
    playbookId: 'CACHE_ENTRY_INVALIDATE',
    level: 'LEVEL_1_AUTO',
    categories: ['PWA_OFFLINE_FAILURE', 'POS_SYNC_FAILURE'],
    maxAttempts: 2,
    cooldownMs: 30_000,
    verificationWindowMs: 60_000,
    rollbackProcedure: 'Re-hydrate entry from authoritative Firestore read.',
    description: 'Invalidate targeted stale cache key (never broad cache flush) and reconcile.',
  },
  {
    playbookId: 'WORKER_RECONNECT_RECOVERY',
    level: 'LEVEL_1_AUTO',
    categories: ['NOTIFICATION_FAILURE', 'WEBHOOK_FAILURE'],
    maxAttempts: 2,
    cooldownMs: 45_000,
    verificationWindowMs: 90_000,
    rollbackProcedure: 'Pause background worker and route to dead-letter queue.',
    description: 'Re-establish transient listener or re-enqueue idempotent job.',
  },
];

const PROTECTED_OPERATIONS = new Set([
  'DELETE_PRODUCTION_DOCUMENT',
  'MODIFY_FIRESTORE_RULES',
  'MODIFY_TENANT_OWNERSHIP',
  'DISABLE_AUTHENTICATION',
  'WEAKEN_AUTHORIZATION',
  'MODIFY_PAYMENT_VERIFICATION',
  'ISSUE_REFUND',
  'CHANGE_UPI_SETTLEMENT',
  'PURGE_BUSINESS_QUEUE',
]);

export interface RemediationExecutionRequest {
  incidentId: string;
  fingerprint: string;
  category: IncidentCategory;
  severity: IncidentSeverityLevel;
  targetService: string;
  environment: 'production' | 'staging' | 'test' | 'development';
  impactedTenants?: number;
  requestedOperation?: string;
  beforeState?: Record<string, unknown>;
  executePlaybook?: () => Promise<{ ok: boolean; afterState?: Record<string, unknown>; error?: string }>;
  verifyRecovery?: () => Promise<{ healthy: boolean; details?: Record<string, unknown> }>;
}

export class SelfHealingEngine {
  private globalKillSwitch = false;
  private observationOnly = process.env.SELF_HEALING_OBSERVATION_ONLY === 'true';
  private disabledServices = new Set<string>();
  private activeLocks = new Map<string, number>(); // fingerprint -> expiresAtMs
  private attemptCounts = new Map<string, number>(); // fingerprint -> count
  private lastAttemptAt = new Map<string, number>();
  private auditHistory: RemediationAuditRecord[] = [];
  private incidentStates = new Map<string, { state: IncidentLifecycleState; recurrenceCount: number }>();

  public setGlobalKillSwitch(disabled: boolean): void {
    this.globalKillSwitch = disabled;
  }

  public setObservationOnly(obsOnly: boolean): void {
    this.observationOnly = obsOnly;
  }

  public setServiceKillSwitch(service: string, disabled: boolean): void {
    if (disabled) this.disabledServices.add(service);
    else this.disabledServices.delete(service);
  }

  public getControlState() {
    return {
      globalKillSwitch: this.globalKillSwitch,
      observationOnly: this.observationOnly,
      disabledServices: [...this.disabledServices],
      activeLocks: this.activeLocks.size,
      totalAuditRecords: this.auditHistory.length,
    };
  }

  public getAuditHistory(limit = 50): RemediationAuditRecord[] {
    return [...this.auditHistory].reverse().slice(0, limit);
  }

  public selectPolicy(category: IncidentCategory): RemediationPolicy | null {
    return APPROVED_REMEDIATION_POLICIES.find((p) => p.categories.includes(category)) ?? null;
  }

  public async handleIncident(req: RemediationExecutionRequest): Promise<RemediationAuditRecord> {
    const now = Date.now();
    const actionId = `rem-${randomUUID().slice(0, 12)}`;

    // 1. Protected operations guard
    if (req.requestedOperation && PROTECTED_OPERATIONS.has(req.requestedOperation)) {
      return this.record({
        actionId,
        incidentId: req.incidentId,
        fingerprint: req.fingerprint,
        category: req.category,
        severity: req.severity,
        targetService: req.targetService,
        environment: req.environment,
        policyName: 'ESCALATE_MANUAL_APPROVAL',
        level: 'LEVEL_2_APPROVAL',
        beforeState: req.beforeState ?? {},
        actionResult: 'BLOCKED',
        afterState: { reason: `Protected operation ${req.requestedOperation} is prohibited autonomously` },
        verificationResult: 'PENDING',
        rollbackProcedure: 'Manual superadmin review required.',
        executedAt: new Date(now).toISOString(),
        initiatingMechanism: 'autonomous_policy_engine',
      });
    }

    // 2. Kill switch checks
    if (this.globalKillSwitch || this.disabledServices.has(req.targetService)) {
      return this.record({
        actionId,
        incidentId: req.incidentId,
        fingerprint: req.fingerprint,
        category: req.category,
        severity: req.severity,
        targetService: req.targetService,
        environment: req.environment,
        policyName: 'ESCALATE_MANUAL_APPROVAL',
        level: 'LEVEL_0_OBSERVE',
        beforeState: req.beforeState ?? {},
        actionResult: 'BLOCKED',
        afterState: { reason: 'Self-healing kill switch active' },
        verificationResult: 'PENDING',
        rollbackProcedure: 'Re-enable self-healing switch after verification.',
        executedAt: new Date(now).toISOString(),
        initiatingMechanism: 'autonomous_policy_engine',
      });
    }

    // 3. Policy lookup — unknown/payment/isolation/regression escalate rather than auto-patch
    const policy = this.selectPolicy(req.category);
    if (!policy) {
      this.incidentStates.set(req.incidentId, { state: 'ESCALATED', recurrenceCount: 0 });
      return this.record({
        actionId,
        incidentId: req.incidentId,
        fingerprint: req.fingerprint,
        category: req.category,
        severity: req.severity,
        targetService: req.targetService,
        environment: req.environment,
        policyName: 'ESCALATE_MANUAL_APPROVAL',
        level: req.category === 'DEPLOYMENT_REGRESSION' ? 'LEVEL_3_CODE_REVIEW' : 'LEVEL_2_APPROVAL',
        beforeState: req.beforeState ?? {},
        actionResult: 'ESCALATED',
        afterState: { reason: `No Level-1 autonomous playbook for ${req.category}` },
        verificationResult: 'PENDING',
        rollbackProcedure: 'Human engineering investigation and approval required.',
        executedAt: new Date(now).toISOString(),
        initiatingMechanism: 'autonomous_policy_engine',
      });
    }

    // 4. Observation-only mode
    if (this.observationOnly) {
      return this.record({
        actionId,
        incidentId: req.incidentId,
        fingerprint: req.fingerprint,
        category: req.category,
        severity: req.severity,
        targetService: req.targetService,
        environment: req.environment,
        policyName: policy.playbookId,
        level: 'LEVEL_0_OBSERVE',
        beforeState: req.beforeState ?? {},
        actionResult: 'SKIPPED_OBSERVATION_ONLY',
        afterState: { recommendedPlaybook: policy.playbookId },
        verificationResult: 'PENDING',
        rollbackProcedure: policy.rollbackProcedure,
        executedAt: new Date(now).toISOString(),
        initiatingMechanism: 'autonomous_policy_engine',
      });
    }

    // 5. Idempotency lock + cooldown + maxAttempts anti-loop protection
    const lockExpiry = this.activeLocks.get(req.fingerprint) ?? 0;
    if (lockExpiry > now) {
      return this.record({
        actionId,
        incidentId: req.incidentId,
        fingerprint: req.fingerprint,
        category: req.category,
        severity: req.severity,
        targetService: req.targetService,
        environment: req.environment,
        policyName: policy.playbookId,
        level: policy.level,
        beforeState: req.beforeState ?? {},
        actionResult: 'BLOCKED',
        afterState: { reason: 'Concurrent remediation lock active' },
        verificationResult: 'PENDING',
        rollbackProcedure: policy.rollbackProcedure,
        executedAt: new Date(now).toISOString(),
        initiatingMechanism: 'autonomous_policy_engine',
      });
    }

    const attempts = this.attemptCounts.get(req.fingerprint) ?? 0;
    const lastAt = this.lastAttemptAt.get(req.fingerprint) ?? 0;
    if (attempts >= policy.maxAttempts || now - lastAt < policy.cooldownMs) {
      this.incidentStates.set(req.incidentId, { state: 'ESCALATED', recurrenceCount: attempts });
      return this.record({
        actionId,
        incidentId: req.incidentId,
        fingerprint: req.fingerprint,
        category: req.category,
        severity: req.severity,
        targetService: req.targetService,
        environment: req.environment,
        policyName: policy.playbookId,
        level: policy.level,
        beforeState: req.beforeState ?? {},
        actionResult: 'ESCALATED',
        afterState: { reason: 'Max attempts or cooldown guard reached', attempts },
        verificationResult: 'FAILED',
        rollbackProcedure: policy.rollbackProcedure,
        executedAt: new Date(now).toISOString(),
        initiatingMechanism: 'autonomous_policy_engine',
      });
    }

    // Acquire bounded lock (TTL = 60s)
    this.activeLocks.set(req.fingerprint, now + 60_000);
    this.attemptCounts.set(req.fingerprint, attempts + 1);
    this.lastAttemptAt.set(req.fingerprint, now);

    try {
      const execResult = req.executePlaybook
        ? await req.executePlaybook()
        : { ok: true, afterState: { playbook: policy.playbookId, applied: true } };

      if (!execResult.ok) {
        this.incidentStates.set(req.incidentId, { state: 'ESCALATED', recurrenceCount: attempts + 1 });
        return this.record({
          actionId,
          incidentId: req.incidentId,
          fingerprint: req.fingerprint,
          category: req.category,
          severity: req.severity,
          targetService: req.targetService,
          environment: req.environment,
          policyName: policy.playbookId,
          level: policy.level,
          beforeState: req.beforeState ?? {},
          actionResult: 'FAILED',
          afterState: { error: execResult.error || 'Playbook execution failed' },
          verificationResult: 'FAILED',
          rollbackProcedure: policy.rollbackProcedure,
          executedAt: new Date().toISOString(),
          initiatingMechanism: 'autonomous_policy_engine',
        });
      }

      // Mandatory independent recovery verification before resolving
      const verify = req.verifyRecovery ? await req.verifyRecovery() : { healthy: false, details: { reason: 'No health verifier supplied' } };
      if (!verify.healthy) {
        this.incidentStates.set(req.incidentId, { state: 'INVESTIGATING', recurrenceCount: attempts + 1 });
        return this.record({
          actionId,
          incidentId: req.incidentId,
          fingerprint: req.fingerprint,
          category: req.category,
          severity: req.severity,
          targetService: req.targetService,
          environment: req.environment,
          policyName: policy.playbookId,
          level: policy.level,
          beforeState: req.beforeState ?? {},
          actionResult: 'EXECUTED',
          afterState: { ...(execResult.afterState ?? {}), verification: verify.details ?? {} },
          verificationResult: 'FAILED',
          rollbackProcedure: policy.rollbackProcedure,
          executedAt: new Date().toISOString(),
          initiatingMechanism: 'autonomous_policy_engine',
        });
      }

      this.incidentStates.set(req.incidentId, { state: 'RESOLVED', recurrenceCount: attempts });
      return this.record({
        actionId,
        incidentId: req.incidentId,
        fingerprint: req.fingerprint,
        category: req.category,
        severity: req.severity,
        targetService: req.targetService,
        environment: req.environment,
        policyName: policy.playbookId,
        level: policy.level,
        beforeState: req.beforeState ?? {},
        actionResult: 'VERIFIED_RESOLVED',
        afterState: { ...(execResult.afterState ?? {}), verification: verify.details ?? {} },
        verificationResult: 'PASSED',
        rollbackProcedure: policy.rollbackProcedure,
        executedAt: new Date().toISOString(),
        initiatingMechanism: 'autonomous_policy_engine',
      });
    } finally {
      this.activeLocks.delete(req.fingerprint);
    }
  }

  public recordRecurrence(incidentId: string): { state: IncidentLifecycleState; recurrenceCount: number } {
    const prev = this.incidentStates.get(incidentId) ?? { state: 'RESOLVED', recurrenceCount: 0 };
    const next = { state: 'REOPENED' as IncidentLifecycleState, recurrenceCount: prev.recurrenceCount + 1 };
    this.incidentStates.set(incidentId, next);
    return next;
  }

  public getIncidentState(incidentId: string) {
    return this.incidentStates.get(incidentId);
  }

  private record(entry: RemediationAuditRecord): RemediationAuditRecord {
    this.auditHistory.push(entry);
    if (this.auditHistory.length > 500) {
      this.auditHistory.shift();
    }
    return entry;
  }

  public reset(): void {
    this.globalKillSwitch = false;
    this.disabledServices.clear();
    this.activeLocks.clear();
    this.attemptCounts.clear();
    this.lastAttemptAt.clear();
    this.auditHistory = [];
    this.incidentStates.clear();
  }
}

export const sharedSelfHealingEngine = new SelfHealingEngine();
