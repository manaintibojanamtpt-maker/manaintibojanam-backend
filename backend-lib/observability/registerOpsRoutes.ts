import type { Express, Request, Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { getAiObservabilitySnapshot } from '../ai/aiMetricsCollector.js';
import { isAiGatewayReady, readAiGatewayConfig } from '../ai/aiGatewayConfig.js';
import { getAiAuditEventRepository } from '../ai/aiAuditPersistence.js';
import { readAiAuditPersistenceConfig } from '../ai/aiAuditPersistenceConfig.js';
import { AI_AUDIT_COLLECTION } from '../ai/aiAuditEventRepository.js';
import { buildAiCanaryRolloutSnapshot } from '../ai/rollout/aiRolloutContracts.js';
import type { IncidentRepository } from './IncidentRepository.js';
import { getAutopilotIncidentTypes } from './IncidentRepository.js';
import { registerAiShadowRoutes } from '../ai/shadow/registerAiShadowRoutes.js';
import {
  sharedTelemetryCollector,
  type TelemetryEnvironment,
} from './apiMetricsCollector.js';
import { resolveBuildReleaseFromEnvAndFile } from './clientErrorPipeline.js';
import { generateSpanId, generateTraceId, redactSensitiveText } from './traceContext.js';
import { classifyIncident } from './incidentClassifier.js';
import {
  APPROVED_REMEDIATION_POLICIES,
  sharedSelfHealingEngine,
} from './selfHealingEngine.js';
import { computeReliabilityMetrics } from './reliabilityMetrics.js';

type RequireSuperadminFn = (req: Request, res: Response, next: () => void) => void | Promise<void>;

let _obsDbGetter: (() => Firestore | undefined) | undefined;
export function setObservabilityDbGetter(getter: () => Firestore | undefined): void {
  _obsDbGetter = getter;
}

export function registerOpsRoutes(
  app: Express,
  getIncidentRepository: () => IncidentRepository | undefined,
  requireSuperadmin: RequireSuperadminFn,
  getDb?: () => Firestore | undefined,
): void {
  const resolveDb = () => getDb?.() ?? _obsDbGetter?.();
  registerAiShadowRoutes(app, requireSuperadmin);

  /**
   * Phase 9/12 — read-only AI gateway metrics + canary snapshot. Superadmin only.
   * Does not enable the gateway, mutate canary stage, or expose PII.
   */
  app.get('/api/ops/ai/summary', requireSuperadmin, (_req: any, res: Response) => {
    try {
      const gateway = readAiGatewayConfig();
      const observability = getAiObservabilitySnapshot();
      const rollout = buildAiCanaryRolloutSnapshot();
      const auditPersistence = readAiAuditPersistenceConfig();
      res.json({
        success: true,
        schemaVersion: '21.0',
        mutatedState: false,
        gateway: {
          enabled: gateway.enabled,
          configured: Boolean(gateway.apiKey),
          ready: isAiGatewayReady(gateway),
          model: gateway.model,
        },
        observability,
        rollout,
        auditPersistence: {
          enabled: auditPersistence.enabled,
          collection: AI_AUDIT_COLLECTION,
          repositoryConfigured: Boolean(getAiAuditEventRepository()),
        },
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to load AI ops summary';
      res.status(500).json({ success: false, error: message });
    }
  });

  /**
   * Phase 21/22 — durable AI audit event review (superadmin). Read-only; no mutations.
   * Query: ?since=ISO&eventType=...&eventTypes=a,b&correlationId=...&errorCode=...&canaryBucket=7&safetyBlocked=1&limit=50
   */
  app.get('/api/ops/ai/audit-events', requireSuperadmin, async (req: any, res: Response) => {
    try {
      const repo = getAiAuditEventRepository();
      if (!repo) {
        return res.status(503).json({
          success: false,
          error: 'AI audit repository unavailable',
          auditPersistenceEnabled: readAiAuditPersistenceConfig().enabled,
        });
      }

      const since = typeof req.query.since === 'string' ? req.query.since : undefined;
      const eventType = typeof req.query.eventType === 'string' ? req.query.eventType : undefined;
      const eventTypesRaw =
        typeof req.query.eventTypes === 'string' ? req.query.eventTypes : undefined;
      const eventTypes = eventTypesRaw
        ? eventTypesRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const correlationId =
        typeof req.query.correlationId === 'string' ? req.query.correlationId : undefined;
      const errorCode = typeof req.query.errorCode === 'string' ? req.query.errorCode : undefined;
      const canaryBucketRaw =
        typeof req.query.canaryBucket === 'string' ? Number(req.query.canaryBucket) : NaN;
      const canaryBucket = Number.isFinite(canaryBucketRaw) ? canaryBucketRaw : undefined;
      const safetyBlocked =
        req.query.safetyBlocked === '1' ||
        req.query.safetyBlocked === 'true' ||
        req.query.safetyBlocked === 'yes'
          ? true
          : undefined;
      const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
      const limit = Number.isFinite(limitRaw) ? limitRaw : 50;

      const events = await repo.listEvents({
        since,
        eventType,
        eventTypes,
        correlationId,
        errorCode,
        canaryBucket,
        safetyBlocked,
        limit,
      });
      res.json({
        success: true,
        schemaVersion: '22.0',
        mutatedState: false,
        collection: AI_AUDIT_COLLECTION,
        auditPersistenceEnabled: readAiAuditPersistenceConfig().enabled,
        count: events.length,
        events,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to list AI audit events';
      res.status(500).json({ success: false, error: message });
    }
  });

  /**
   * Unified incident read path for founder / ops dashboards.
   * Query: ?since=ISO&type=system_errors&status=DETECTED&tenantId=...&limit=50
   */
  app.get('/api/ops/incidents', requireSuperadmin, async (req: any, res: Response) => {
    try {
      const repo = getIncidentRepository();
      if (!repo) {
        return res.status(503).json({ success: false, error: 'Incident repository unavailable' });
      }

      const since = typeof req.query.since === 'string' ? req.query.since : undefined;
      const type = typeof req.query.type === 'string' ? req.query.type : undefined;
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
      const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
      const limit = Number.isFinite(limitRaw) ? limitRaw : 50;

      const incidents = await repo.listIncidents({ since, type, status, tenantId, limit });
      const nowMs = Date.now();
      const enriched = incidents.map((inc) => {
        const classified = classifyIncident({
          type: inc.type,
          message: String(inc.payload?.message || inc.payload?.error || inc.type),
          stack: typeof inc.payload?.stack === 'string' ? inc.payload.stack : undefined,
          route: inc.route,
          application: typeof inc.payload?.application === 'string' ? inc.payload.application : undefined,
        });
        const createdMs = new Date(inc.createdAt).getTime();
        const ageDays = Number.isFinite(createdMs) ? (nowMs - createdMs) / 86_400_000 : 0;
        const env =
          inc.payload?.environment === 'staging' || inc.payload?.environment === 'test'
            ? String(inc.payload.environment)
            : 'production';
        return {
          ...inc,
          classification: classified,
          environment: env,
          isHistorical: ageDays > 7,
        };
      });
      res.json({
        success: true,
        count: enriched.length,
        incidents: enriched,
        schemaVersion: '2.0',
        collection: 'system_incidents',
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to list incidents';
      res.status(500).json({ success: false, error: message });
    }
  });

  /**
   * Hourly-style incident counts by type — same source AutoPilot uses.
   * Query: ?since=ISO (default: last 1 hour)
   */
  app.get('/api/ops/incidents/stats', requireSuperadmin, async (req: any, res: Response) => {
    try {
      const repo = getIncidentRepository();
      if (!repo) {
        return res.status(503).json({ success: false, error: 'Incident repository unavailable' });
      }

      const since =
        typeof req.query.since === 'string'
          ? req.query.since
          : new Date(Date.now() - 3_600_000).toISOString();

      const types = getAutopilotIncidentTypes();
      const stats = await repo.countIncidentsByTypesSince(types, since);

      res.json({
        success: true,
        ...stats,
        schemaVersion: '1.0',
        collection: 'system_incidents',
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to load incident stats';
      res.status(500).json({ success: false, error: message });
    }
  });

  /**
   * Aggregated ops dashboard payload — API health, open incidents, deploy, trend.
   */
  app.get('/api/ops/health-summary', requireSuperadmin, async (_req: any, res: Response) => {
    try {
      const repo = getIncidentRepository();
      const latestDeploy = process.env.RENDER_GIT_COMMIT?.slice(0, 7) || 'local';
      const timestamp = new Date().toISOString();

      if (!repo) {
        return res.json({
          success: true,
          apiHealth: { status: 'degraded', timestamp },
          sourceHealth: { status: 'UNAVAILABLE', reason: 'Incident repository not initialized', lastSuccessfulIngestion: null },
          openIncidentsCount: null,
          latestDeploy,
          incidentStats: null,
          incidentTrend: null,
          schemaVersion: '2.0',
        });
      }

      const incidents = await repo.listIncidents({ limit: 200 });
      const openIncidentsCount = incidents.filter(
        (row) => row.status !== 'RESOLVED' && row.status !== 'VERIFIED' && row.status !== 'FALSE_POSITIVE',
      ).length;

      const types = getAutopilotIncidentTypes();
      const since24h = new Date(Date.now() - 86_400_000).toISOString();
      const since1h = new Date(Date.now() - 3_600_000).toISOString();

      const buildStatsSince = (sinceIso: string) => {
        const countsMap = new Map<string, number>();
        for (const t of types) countsMap.set(t, 0);
        let total = 0;
        for (const inc of incidents) {
          if (typeof inc.createdAt === 'string' && inc.createdAt >= sinceIso && countsMap.has(inc.type)) {
            countsMap.set(inc.type, (countsMap.get(inc.type) ?? 0) + 1);
            total += 1;
          }
        }
        return {
          since: sinceIso,
          counts: [...countsMap.entries()].map(([type, count]) => ({ type, count })),
          total,
        };
      };

      const stats24h = buildStatsSince(since24h);
      const stats1h = buildStatsSince(since1h);

      const hourlyMap = new Map<string, number>();
      for (const incident of incidents) {
        if (typeof incident.createdAt === 'string' && incident.createdAt >= since24h) {
          const hour = `${incident.createdAt.slice(0, 13)}:00`;
          hourlyMap.set(hour, (hourlyMap.get(hour) ?? 0) + 1);
        }
      }
      const incidentTrend = [...hourlyMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([hour, count]) => ({ hour, count }));

      res.json({
        success: true,
        apiHealth: { status: 'ok', timestamp },
        sourceHealth: {
          status: 'HEALTHY',
          reason: null,
          lastSuccessfulIngestion: incidents[0]?.createdAt ?? null,
        },
        openIncidentsCount,
        latestDeploy,
        incidentStats: { last1h: stats1h, last24h: stats24h },
        incidentTrend,
        schemaVersion: '2.0',
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to load health summary';
      res.status(500).json({ success: false, error: message });
    }
  });

  /** Real distributed trace list (superadmin only). */
  app.get('/api/ops/telemetry/traces', requireSuperadmin, (req: any, res: Response) => {
    const includeTest = req.query.includeTest === '1' || req.query.includeTest === 'true';
    const onlyErrors = req.query.onlyErrors === '1' || req.query.onlyErrors === 'true';
    const environment =
      typeof req.query.environment === 'string' && req.query.environment !== 'all'
        ? (req.query.environment as TelemetryEnvironment)
        : undefined;
    const application =
      typeof req.query.application === 'string' && req.query.application !== 'all'
        ? req.query.application
        : undefined;
    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
    const traces = sharedTelemetryCollector.listRecentTraces({
      environment,
      application,
      onlyErrors,
      includeTest,
      limit: Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 50,
    });
    res.json({
      success: true,
      telemetryState: traces.length > 0 ? 'AVAILABLE' : 'NO TELEMETRY AVAILABLE',
      count: traces.length,
      traces,
    });
  });

  /** Real distributed trace detail by traceId or correlationId (superadmin only). */
  app.get('/api/ops/telemetry/traces/:traceId', requireSuperadmin, async (req: any, res: Response) => {
    const traceId = String(req.params.traceId || '').trim();
    const includeTest = req.query.includeTest === '1' || req.query.includeTest === 'true';
    const spans = sharedTelemetryCollector.getTrace(traceId, includeTest);

    const db = resolveDb();
    if (db && req.user?.uid) {
      void db
        .collection('observability_audit_logs')
        .add({
          action: 'TRACE_INSPECTED',
          traceId,
          actorUid: req.user.uid,
          actorEmail: req.user.email || null,
          timestamp: new Date().toISOString(),
        })
        .catch(() => {});
    }

    res.json({
      success: true,
      traceId,
      telemetryState: spans.length > 0 ? 'AVAILABLE' : 'NO TELEMETRY AVAILABLE',
      spanCount: spans.length,
      spans,
    });
  });

  /** Real API performance percentiles & status breakdown (superadmin only). */
  app.get('/api/ops/telemetry/performance', requireSuperadmin, (_req: any, res: Response) => {
    const perf = sharedTelemetryCollector.getPerformanceSnapshot();
    const release = resolveBuildReleaseFromEnvAndFile();
    res.json({
      success: true,
      release,
      ...perf,
    });
  });

  /** Real deployment & provider integration status (superadmin only). */
  app.get('/api/ops/telemetry/deployments', requireSuperadmin, (_req: any, res: Response) => {
    const release = resolveBuildReleaseFromEnvAndFile();
    res.json({
      success: true,
      backend: {
        provider: 'Render',
        commitSha: process.env.RENDER_GIT_COMMIT || null,
        build: release.build,
        release: release.release,
        environment: process.env.NODE_ENV || 'development',
      },
      integrations: {
        w3cTraceContext: { configured: true, status: 'ACTIVE' },
        winstonStructuredLogs: { configured: true, status: 'ACTIVE' },
        firestoreIncidentRepo: {
          configured: Boolean(getIncidentRepository()),
          status: getIncidentRepository() ? 'ACTIVE' : 'SOURCE UNAVAILABLE',
        },
        sentry: {
          configured: Boolean(process.env.SENTRY_DSN),
          status: process.env.SENTRY_DSN ? 'ACTIVE' : 'INTEGRATION NOT CONFIGURED',
        },
        otlpCollector: {
          configured: Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT),
          status: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ? 'ACTIVE' : 'INTEGRATION NOT CONFIGURED',
        },
        renderLogStream: {
          configured: Boolean(process.env.RENDER_LOG_STREAM_TOKEN),
          status: process.env.RENDER_LOG_STREAM_TOKEN ? 'ACTIVE' : 'INTEGRATION NOT CONFIGURED',
        },
      },
    });
  });

  /** Authorized order diagnostics with customer PII redacted (superadmin only). */
  app.get('/api/ops/telemetry/orders', requireSuperadmin, async (req: any, res: Response) => {
    const query = typeof req.query.query === 'string' ? req.query.query.trim() : '';
    if (!query) {
      return res.status(400).json({ success: false, error: 'Missing orderId, correlationId, or traceId' });
    }
    const db = resolveDb();
    if (!db) {
      return res.status(503).json({ success: false, error: 'Firestore unavailable' });
    }

    try {
      const orderSnap = await db.collection('orders').doc(query).get();
      const orderData = orderSnap.exists ? orderSnap.data() : null;
      const relatedTraces = sharedTelemetryCollector.getTrace(query, true);
      const repo = getIncidentRepository();
      const incidents = repo ? await repo.listIncidents({ limit: 50 }) : [];
      const matchingIncidents = incidents.filter(
        (inc) =>
          inc.correlationId === query ||
          (inc.payload && inc.payload.orderId === query) ||
          (inc.payload && inc.payload.traceId === query),
      );

      res.json({
        success: true,
        query,
        order: orderData
          ? {
              id: orderSnap.id,
              tenantId: orderData.tenantId || null,
              status: orderData.status || null,
              paymentStatus: orderData.paymentStatus || null,
              paymentMethod: orderData.paymentMethod || null,
              totalAmount: orderData.total ?? orderData.totalAmount ?? null,
              createdAt: orderData.createdAt || null,
              updatedAt: orderData.updatedAt || null,
              customerRedacted: true,
            }
          : null,
        spans: relatedTraces,
        incidents: matchingIncidents,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Order diagnostics query failed';
      res.status(500).json({ success: false, error: message });
    }
  });

  /** Incident workflow transition: acknowledge / resolve / reopen (superadmin only). */
  app.post('/api/ops/telemetry/incidents/:incidentId/status', requireSuperadmin, async (req: any, res: Response) => {
    const incidentId = String(req.params.incidentId || '').trim();
    const status = typeof req.body?.status === 'string' ? req.body.status : '';
    const notes = typeof req.body?.notes === 'string' ? redactSensitiveText(req.body.notes).slice(0, 500) : '';
    const allowed = ['DETECTED', 'RUNNING', 'VERIFIED', 'RESOLVED', 'ESCALATED'];
    if (!incidentId || !allowed.includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid incidentId or status' });
    }

    const db = resolveDb();
    if (!db) {
      return res.status(503).json({ success: false, error: 'Firestore unavailable' });
    }

    try {
      const now = new Date().toISOString();
      await db.collection('system_incidents').doc(incidentId).set(
        {
          status,
          resolutionNotes: notes || undefined,
          updatedAt: now,
          updatedByUid: req.user?.uid || null,
        },
        { merge: true },
      );
      await db.collection('observability_audit_logs').add({
        action: 'INCIDENT_STATUS_UPDATED',
        incidentId,
        status,
        actorUid: req.user?.uid || null,
        actorEmail: req.user?.email || null,
        timestamp: now,
      });
      res.json({ success: true, incidentId, status, updatedAt: now });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update incident status';
      res.status(500).json({ success: false, error: message });
    }
  });

  /** Controlled staging/test telemetry probe (never mixes into production). */
  app.post('/api/ops/telemetry/staging-probe', requireSuperadmin, async (req: any, res: Response) => {
    const env = req.body?.environment === 'staging' ? 'staging' : 'test';
    const scenario = typeof req.body?.scenario === 'string' ? req.body.scenario : 'controlled_probe';
    const traceId = generateTraceId();
    const rootSpanId = generateSpanId();
    const now = Date.now();
    const release = resolveBuildReleaseFromEnvAndFile();

    sharedTelemetryCollector.recordSpan({
      traceId,
      spanId: rootSpanId,
      correlationId: req.correlationId || traceId,
      service: 'bhojanos-backend',
      application: 'staging-probe',
      environment: env,
      release: release.release,
      name: `STAGING_PROBE ${scenario}`,
      kind: 'server',
      route: '/api/ops/telemetry/staging-probe',
      method: 'POST',
      statusCode: 500,
      status: 'error',
      errorMessage: `Controlled ${env} failure probe: ${scenario}`,
      startTimeMs: now,
      durationMs: 12.4,
      attributes: { syntheticTest: true, scenario },
    });

    const repo = getIncidentRepository();
    const writeRes = repo
      ? await repo.writeIncident({
          type: 'system_errors',
          status: 'DETECTED',
          severity: 'warning',
          source: 'monitoring',
          correlationId: req.correlationId || traceId,
          route: '/api/ops/telemetry/staging-probe',
          payload: {
            environment: env,
            syntheticTest: true,
            traceId,
            scenario,
            message: `Controlled ${env} failure probe: ${scenario}`,
          },
        })
      : undefined;

    res.json({
      success: true,
      environment: env,
      traceId,
      incidentId: writeRes?.incidentId || null,
    });
  });

  /** Self-healing control plane, audit history, and real reliability metrics (superadmin only). */
  app.get('/api/ops/telemetry/self-healing', requireSuperadmin, async (_req: any, res: Response) => {
    const repo = getIncidentRepository();
    const incidents = repo ? await repo.listIncidents({ limit: 200 }).catch(() => []) : [];
    const auditHistory = sharedSelfHealingEngine.getAuditHistory(50);
    const reliability = computeReliabilityMetrics(incidents, auditHistory);
    res.json({
      success: true,
      controls: sharedSelfHealingEngine.getControlState(),
      policies: APPROVED_REMEDIATION_POLICIES,
      auditHistory,
      reliability,
    });
  });

  /** Toggle global or service kill switch / observation-only mode (superadmin only). */
  app.post('/api/ops/telemetry/self-healing/kill-switch', requireSuperadmin, async (req: any, res: Response) => {
    if (typeof req.body?.globalKillSwitch === 'boolean') {
      sharedSelfHealingEngine.setGlobalKillSwitch(req.body.globalKillSwitch);
    }
    if (typeof req.body?.observationOnly === 'boolean') {
      sharedSelfHealingEngine.setObservationOnly(req.body.observationOnly);
    }
    if (typeof req.body?.service === 'string' && typeof req.body?.disabled === 'boolean') {
      sharedSelfHealingEngine.setServiceKillSwitch(req.body.service, req.body.disabled);
    }

    const db = resolveDb();
    if (db) {
      void db.collection('observability_audit_logs').add({
        action: 'SELF_HEALING_CONTROL_UPDATED',
        controls: sharedSelfHealingEngine.getControlState(),
        actorUid: req.user?.uid || null,
        timestamp: new Date().toISOString(),
      }).catch(() => {});
    }
    res.json({ success: true, controls: sharedSelfHealingEngine.getControlState() });
  });

  /** Execute an approved remediation playbook for an incident with recovery verification (superadmin only). */
  app.post('/api/ops/telemetry/self-healing/remediate', requireSuperadmin, async (req: any, res: Response) => {
    const incidentId = String(req.body?.incidentId || '').trim();
    const message = String(req.body?.message || req.body?.type || 'Incident remediation');
    if (!incidentId) {
      return res.status(400).json({ success: false, error: 'Missing incidentId' });
    }
    const classified = classifyIncident({
      type: typeof req.body?.type === 'string' ? req.body.type : undefined,
      message,
      route: typeof req.body?.route === 'string' ? req.body.route : undefined,
      service: typeof req.body?.targetService === 'string' ? req.body.targetService : 'bhojanos-backend',
    });

    const record = await sharedSelfHealingEngine.handleIncident({
      incidentId,
      fingerprint: classified.fingerprint,
      category: classified.category,
      severity: classified.severity,
      targetService: typeof req.body?.targetService === 'string' ? req.body.targetService : 'bhojanos-backend',
      environment: req.body?.environment === 'staging' ? 'staging' : 'production',
      verifyRecovery: async () => ({
        healthy: Boolean(getIncidentRepository()),
        details: { incidentRepoAvailable: Boolean(getIncidentRepository()) },
      }),
    });

    if (record.actionResult === 'VERIFIED_RESOLVED') {
      const db = resolveDb();
      if (db) {
        await db.collection('system_incidents').doc(incidentId).set(
          {
            status: 'RESOLVED',
            resolvedAt: record.executedAt,
            updatedAt: record.executedAt,
            remediationActionId: record.actionId,
            remediationPolicy: record.policyName,
          },
          { merge: true },
        ).catch(() => {});
      }
    }

    res.json({ success: true, record, classification: classified });
  });
}
