import { generateSpanId, normalizeRoutePath, redactSensitiveText } from './traceContext.js';

export type TelemetryEnvironment = 'production' | 'staging' | 'test' | 'development';
export type TrafficClass = 'customer' | 'internal_ops' | 'health_probe' | 'remediation' | 'staging_test';

export function classifyTraffic(
  route: string | undefined,
  application: string,
  environment: TelemetryEnvironment,
): TrafficClass {
  if (environment === 'staging' || environment === 'test') return 'staging_test';
  if (application === 'bhojanos-self-healing') return 'remediation';
  if (route?.startsWith('/api/ops') || application === 'bhojanos-internal-ops') return 'internal_ops';
  if (route?.startsWith('/api/health')) return 'health_probe';
  return 'customer';
}

export interface TraceSpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  linkedTraceId?: string;
  correlationId: string;
  service: string;
  application: string;
  environment: TelemetryEnvironment;
  trafficClass?: TrafficClass;
  release: string;
  name: string;
  kind: 'server' | 'client' | 'internal' | 'webhook';
  route?: string;
  method?: string;
  statusCode?: number;
  status: 'ok' | 'error';
  errorMessage?: string;
  startTimeMs: number;
  durationMs: number;
  attributes?: Record<string, string | number | boolean>;
}

export interface RouteMetricSummary {
  route: string;
  method: string;
  count: number;
  error4xx: number;
  error5xx: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number | null;
  maxMs: number;
}

export interface ApiPerformanceSnapshot {
  telemetryState: 'AVAILABLE' | 'NO TELEMETRY AVAILABLE';
  lastIngestionAt: string | null;
  totalRequests: number;
  error4xxCount: number;
  error5xxCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  slowEndpoints: RouteMetricSummary[];
  routes: RouteMetricSummary[];
}

const MAX_SPANS = 600;
const MAX_SAMPLES_PER_ROUTE = 200;

function computePercentile(sorted: number[], percentile: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[idx] * 100) / 100;
}

export class TelemetryCollector {
  private spans: TraceSpanRecord[] = [];
  private routeBuckets = new Map<
    string,
    {
      route: string;
      method: string;
      durations: number[];
      count: number;
      error4xx: number;
      error5xx: number;
      maxMs: number;
    }
  >();
  private lastIngestionAt: string | null = null;

  public recordSpan(span: Omit<TraceSpanRecord, 'spanId'> & { spanId?: string }): TraceSpanRecord {
    const trafficClass =
      span.trafficClass ?? classifyTraffic(span.route, span.application, span.environment);
    const normalized: TraceSpanRecord = {
      ...span,
      trafficClass,
      spanId: span.spanId || generateSpanId(),
      errorMessage: span.errorMessage ? redactSensitiveText(span.errorMessage) : undefined,
    };

    this.spans.push(normalized);
    if (this.spans.length > MAX_SPANS) {
      this.spans.shift();
    }
    this.lastIngestionAt = new Date(normalized.startTimeMs + normalized.durationMs).toISOString();

    if (
      normalized.kind === 'server' &&
      normalized.route &&
      normalized.method &&
      normalized.trafficClass === 'customer'
    ) {
      const route = normalizeRoutePath(normalized.route);
      const method = normalized.method.toUpperCase();
      const key = `${method} ${route}`;
      let bucket = this.routeBuckets.get(key);
      if (!bucket) {
        bucket = {
          route,
          method,
          durations: [],
          count: 0,
          error4xx: 0,
          error5xx: 0,
          maxMs: 0,
        };
        this.routeBuckets.set(key, bucket);
      }

      bucket.count += 1;
      bucket.durations.push(normalized.durationMs);
      if (bucket.durations.length > MAX_SAMPLES_PER_ROUTE) {
        bucket.durations.shift();
      }
      if (normalized.durationMs > bucket.maxMs) {
        bucket.maxMs = Math.round(normalized.durationMs * 100) / 100;
      }
      const code = normalized.statusCode ?? 200;
      if (code >= 400 && code < 500) bucket.error4xx += 1;
      if (code >= 500) bucket.error5xx += 1;
    }

    return normalized;
  }

  public getTrace(traceId: string, includeTest = false): TraceSpanRecord[] {
    return this.spans
      .filter(
        (s) =>
          (s.traceId === traceId || s.correlationId === traceId || s.linkedTraceId === traceId) &&
          (includeTest || (s.environment !== 'test' && s.environment !== 'staging')),
      )
      .sort((a, b) => a.startTimeMs - b.startTimeMs);
  }

  public listRecentTraces(options?: {
    environment?: TelemetryEnvironment;
    application?: string;
    onlyErrors?: boolean;
    includeTest?: boolean;
    limit?: number;
  }): Array<{
    traceId: string;
    correlationId: string;
    rootName: string;
    service: string;
    application: string;
    environment: TelemetryEnvironment;
    release: string;
    status: 'ok' | 'error';
    spanCount: number;
    durationMs: number;
    startedAt: string;
  }> {
    const includeTest = Boolean(options?.includeTest);
    const grouped = new Map<string, TraceSpanRecord[]>();

    for (const span of this.spans) {
      if (!includeTest && (span.environment === 'test' || span.environment === 'staging')) {
        continue;
      }
      if (options?.environment && span.environment !== options.environment) continue;
      if (options?.application && span.application !== options.application) continue;

      const list = grouped.get(span.traceId) ?? [];
      list.push(span);
      grouped.set(span.traceId, list);
    }

    const summaries = [...grouped.entries()].map(([traceId, spans]) => {
      const sorted = [...spans].sort((a, b) => a.startTimeMs - b.startTimeMs);
      const root = sorted[0];
      const hasError = sorted.some((s) => s.status === 'error');
      const maxEnd = Math.max(...sorted.map((s) => s.startTimeMs + s.durationMs));
      return {
        traceId,
        correlationId: root.correlationId,
        rootName: root.name,
        service: root.service,
        application: root.application,
        environment: root.environment,
        release: root.release,
        status: (hasError ? 'error' : 'ok') as 'ok' | 'error',
        spanCount: sorted.length,
        durationMs: Math.round((maxEnd - root.startTimeMs) * 100) / 100,
        startedAt: new Date(root.startTimeMs).toISOString(),
      };
    });

    const filtered = options?.onlyErrors
      ? summaries.filter((s) => s.status === 'error')
      : summaries;

    return filtered
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, options?.limit ?? 50);
  }

  public getPerformanceSnapshot(): ApiPerformanceSnapshot {
    if (this.routeBuckets.size === 0) {
      return {
        telemetryState: 'NO TELEMETRY AVAILABLE',
        lastIngestionAt: this.lastIngestionAt,
        totalRequests: 0,
        error4xxCount: 0,
        error5xxCount: 0,
        p50Ms: null,
        p95Ms: null,
        p99Ms: null,
        slowEndpoints: [],
        routes: [],
      };
    }

    const allDurations: number[] = [];
    let totalRequests = 0;
    let error4xxCount = 0;
    let error5xxCount = 0;
    const routes: RouteMetricSummary[] = [];

    for (const bucket of this.routeBuckets.values()) {
      const sorted = [...bucket.durations].sort((a, b) => a - b);
      allDurations.push(...sorted);
      totalRequests += bucket.count;
      error4xxCount += bucket.error4xx;
      error5xxCount += bucket.error5xx;

      routes.push({
        route: bucket.route,
        method: bucket.method,
        count: bucket.count,
        error4xx: bucket.error4xx,
        error5xx: bucket.error5xx,
        p50Ms: computePercentile(sorted, 50),
        p95Ms: computePercentile(sorted, 95),
        p99Ms: sorted.length >= 20 ? computePercentile(sorted, 99) : null,
        maxMs: bucket.maxMs,
      });
    }

    allDurations.sort((a, b) => a - b);
    routes.sort((a, b) => b.p95Ms - a.p95Ms);

    return {
      telemetryState: 'AVAILABLE',
      lastIngestionAt: this.lastIngestionAt,
      totalRequests,
      error4xxCount,
      error5xxCount,
      p50Ms: computePercentile(allDurations, 50),
      p95Ms: computePercentile(allDurations, 95),
      p99Ms: allDurations.length >= 20 ? computePercentile(allDurations, 99) : null,
      slowEndpoints: routes.slice(0, 10),
      routes,
    };
  }

  public reset(): void {
    this.spans = [];
    this.routeBuckets.clear();
    this.lastIngestionAt = null;
  }
}

export const sharedTelemetryCollector = new TelemetryCollector();
