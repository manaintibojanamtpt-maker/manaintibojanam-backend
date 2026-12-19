import test from 'node:test';
import assert from 'node:assert/strict';
import { buildErrorFingerprint, classifyIncident } from '../incidentClassifier.js';
import { SelfHealingEngine } from '../selfHealingEngine.js';
import { computeReliabilityMetrics } from '../reliabilityMetrics.js';

test('incidentClassifier separates security denials, OPTIONS noise, and normalizes fingerprints', () => {
  const preflight = classifyIncident({ method: 'OPTIONS', statusCode: 204, route: '/api/ops/incidents' });
  assert.equal(preflight.ignoreAsNoise, true);

  const auth401 = classifyIncident({ statusCode: 401, route: '/api/ops/telemetry/traces', message: 'Unauthorized' });
  assert.equal(auth401.category, 'AUTHENTICATION_ERROR');
  assert.equal(auth401.isExpectedSecurityDenial, true);
  assert.equal(auth401.severity, 'INFO');

  const fp1 = buildErrorFingerprint({
    category: 'FIRESTORE_ERROR',
    message: 'FAILED_PRECONDITION for order 550e8400-e29b-41d4-a716-446655440000',
    route: '/api/orders/12345',
  });
  const fp2 = buildErrorFingerprint({
    category: 'FIRESTORE_ERROR',
    message: 'FAILED_PRECONDITION for order 11111111-2222-3333-4444-555555555555',
    route: '/api/orders/99999',
  });
  assert.equal(fp1, fp2);
});

test('SelfHealingEngine resolves only when recovery verification passes, and reopens on recurrence', async () => {
  const engine = new SelfHealingEngine();

  // Failed verification must NOT resolve
  const unverified = await engine.handleIncident({
    incidentId: 'inc-1',
    fingerprint: 'fp-timeout-1',
    category: 'TIMEOUT',
    severity: 'SEV-3',
    targetService: 'sarvam-voice',
    environment: 'staging',
    verifyRecovery: async () => ({ healthy: false }),
  });
  assert.equal(unverified.actionResult, 'EXECUTED');
  assert.equal(unverified.verificationResult, 'FAILED');
  assert.equal(engine.getIncidentState('inc-1')?.state, 'INVESTIGATING');

  // Verified recovery resolves incident
  const engine2 = new SelfHealingEngine();
  const verified = await engine2.handleIncident({
    incidentId: 'inc-2',
    fingerprint: 'fp-firestore-1',
    category: 'FIRESTORE_ERROR',
    severity: 'SEV-2',
    targetService: 'bhojanos-backend',
    environment: 'staging',
    verifyRecovery: async () => ({ healthy: true, details: { ok: true } }),
  });
  assert.equal(verified.actionResult, 'VERIFIED_RESOLVED');
  assert.equal(verified.verificationResult, 'PASSED');
  assert.equal(engine2.getIncidentState('inc-2')?.state, 'RESOLVED');

  // Recurrence reopens incident
  const reopened = engine2.recordRecurrence('inc-2');
  assert.equal(reopened.state, 'REOPENED');
  assert.equal(reopened.recurrenceCount, 1);
});

test('SelfHealingEngine enforces kill switch, protected operations, and escalates unknown/payment faults', async () => {
  const engine = new SelfHealingEngine();

  const blocked = await engine.handleIncident({
    incidentId: 'inc-prot',
    fingerprint: 'fp-prot',
    category: 'FIRESTORE_ERROR',
    severity: 'SEV-1',
    targetService: 'bhojanos-backend',
    environment: 'production',
    requestedOperation: 'DELETE_PRODUCTION_DOCUMENT',
  });
  assert.equal(blocked.actionResult, 'BLOCKED');

  const escalatedPayment = await engine.handleIncident({
    incidentId: 'inc-pay',
    fingerprint: 'fp-pay',
    category: 'PAYMENT_FAILURE',
    severity: 'SEV-1',
    targetService: 'razorpay',
    environment: 'production',
  });
  assert.equal(escalatedPayment.actionResult, 'ESCALATED');

  engine.setGlobalKillSwitch(true);
  const killed = await engine.handleIncident({
    incidentId: 'inc-kill',
    fingerprint: 'fp-kill',
    category: 'TIMEOUT',
    severity: 'SEV-3',
    targetService: 'bhojanos-backend',
    environment: 'staging',
  });
  assert.equal(killed.actionResult, 'BLOCKED');
});

test('computeReliabilityMetrics returns INSUFFICIENT DATA when empty and accurate rates when populated', () => {
  const empty = computeReliabilityMetrics([], []);
  assert.equal(empty.mttrMinutes, 'INSUFFICIENT DATA');
  assert.equal(empty.autoRecoveryRatePct, 'INSUFFICIENT DATA');

  const populated = computeReliabilityMetrics(
    [
      {
        incidentId: 'i1',
        status: 'RESOLVED',
        createdAt: '2026-12-19T10:00:00.000Z',
        updatedAt: '2026-12-19T10:10:00.000Z',
        resolvedAt: '2026-12-19T10:10:00.000Z',
      },
    ],
    [
      {
        actionId: 'a1',
        incidentId: 'i1',
        fingerprint: 'fp1',
        category: 'TIMEOUT',
        severity: 'SEV-3',
        targetService: 'bhojanos-backend',
        environment: 'production',
        policyName: 'TRANSIENT_BACKOFF_RETRY',
        level: 'LEVEL_1_AUTO',
        beforeState: {},
        actionResult: 'VERIFIED_RESOLVED',
        afterState: {},
        verificationResult: 'PASSED',
        rollbackProcedure: 'none',
        executedAt: '2026-12-19T10:05:00.000Z',
        initiatingMechanism: 'autonomous_policy_engine',
      },
    ],
  );
  assert.equal(populated.mttrMinutes, 10);
  assert.equal(populated.autoRecoveryRatePct, 100);
});
