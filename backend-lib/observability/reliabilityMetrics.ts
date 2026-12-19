import type { RemediationAuditRecord } from './selfHealingEngine.js';

export interface ReliabilityIncidentSample {
  incidentId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  acknowledgedAt?: string;
  resolvedAt?: string;
  recurrenceCount?: number;
  duplicateCount?: number;
}

export interface ReliabilityMetricsSnapshot {
  sampleSize: number;
  mttrMinutes: number | 'INSUFFICIENT DATA';
  mttaMinutes: number | 'INSUFFICIENT DATA';
  recurrenceRatePct: number | 'INSUFFICIENT DATA';
  autoRecoveryRatePct: number | 'INSUFFICIENT DATA';
  remediationFailureRatePct: number | 'INSUFFICIENT DATA';
  falsePositiveRatePct: number | 'INSUFFICIENT DATA';
}

export function computeReliabilityMetrics(
  incidents: ReliabilityIncidentSample[],
  remediations: RemediationAuditRecord[],
): ReliabilityMetricsSnapshot {
  if (incidents.length === 0) {
    return {
      sampleSize: 0,
      mttrMinutes: 'INSUFFICIENT DATA',
      mttaMinutes: 'INSUFFICIENT DATA',
      recurrenceRatePct: 'INSUFFICIENT DATA',
      autoRecoveryRatePct: 'INSUFFICIENT DATA',
      remediationFailureRatePct: 'INSUFFICIENT DATA',
      falsePositiveRatePct: 'INSUFFICIENT DATA',
    };
  }

  const resolvedDurations: number[] = [];
  const ackDurations: number[] = [];
  let reopenedOrRecurrent = 0;
  let falsePositives = 0;

  for (const inc of incidents) {
    const createdMs = new Date(inc.createdAt).getTime();
    if (!Number.isFinite(createdMs)) continue;

    if (inc.status === 'RESOLVED' || inc.status === 'VERIFIED') {
      const endMs = new Date(inc.resolvedAt || inc.updatedAt).getTime();
      if (Number.isFinite(endMs) && endMs >= createdMs) {
        resolvedDurations.push((endMs - createdMs) / 60_000);
      }
    }
    if (inc.acknowledgedAt) {
      const ackMs = new Date(inc.acknowledgedAt).getTime();
      if (Number.isFinite(ackMs) && ackMs >= createdMs) {
        ackDurations.push((ackMs - createdMs) / 60_000);
      }
    }
    if (inc.status === 'REOPENED' || (inc.recurrenceCount ?? 0) > 0) reopenedOrRecurrent += 1;
    if (inc.status === 'FALSE_POSITIVE') falsePositives += 1;
  }

  const avg = (arr: number[]) =>
    arr.length > 0 ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : 'INSUFFICIENT DATA';

  const autoAttempts = remediations.filter(
    (r) => r.actionResult === 'VERIFIED_RESOLVED' || r.actionResult === 'FAILED' || r.actionResult === 'EXECUTED',
  );
  const autoSuccess = autoAttempts.filter((r) => r.actionResult === 'VERIFIED_RESOLVED').length;
  const autoFailed = autoAttempts.filter((r) => r.actionResult === 'FAILED').length;

  return {
    sampleSize: incidents.length,
    mttrMinutes: avg(resolvedDurations),
    mttaMinutes: avg(ackDurations),
    recurrenceRatePct: Math.round((reopenedOrRecurrent / incidents.length) * 10000) / 100,
    autoRecoveryRatePct:
      autoAttempts.length > 0 ? Math.round((autoSuccess / autoAttempts.length) * 10000) / 100 : 'INSUFFICIENT DATA',
    remediationFailureRatePct:
      autoAttempts.length > 0 ? Math.round((autoFailed / autoAttempts.length) * 10000) / 100 : 'INSUFFICIENT DATA',
    falsePositiveRatePct: Math.round((falsePositives / incidents.length) * 10000) / 100,
  };
}
