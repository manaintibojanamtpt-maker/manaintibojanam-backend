import type { Firestore } from 'firebase-admin/firestore';
import { computePlatformSuperadminMetrics } from '../../src/lib/platformSuperadminMetrics.js';
import { BoundedReadCache, type CacheHitStatus } from '../shared/boundedReadCache.js';
import {
  isFirestoreQuotaError,
  sharedFirestoreQuotaTracker,
  type QuotaBackoffTracker,
} from '../shared/firestoreQuotaBackoff.js';
import { compareTimestampsDesc } from '../shared/timestampNormalization.js';

export interface LeadFunnelCounts {
  website_visit: number;
  widget_open: number;
  conversation_start: number;
  conversation_complete: number;
  business_qualified: number;
  mobile_collected: number;
  consent_granted: number;
  leads_registered: number;
  demos_scheduled: number;
  demos_completed: number;
  onboardings_started: number;
  customers_converted: number;
}

export interface SuperadminDataPayload {
  success: true;
  tenants: Record<string, unknown>[];
  leads: Record<string, unknown>[];
  releases: Record<string, unknown>[];
  metrics: ReturnType<typeof computePlatformSuperadminMetrics>;
  pendingKyc: Record<string, unknown>[];
  leadFunnel?: LeadFunnelCounts;
  projectId: string | null;
  syncedAt: string;
  cacheStatus?: CacheHitStatus;
  stale?: boolean;
}

export interface SuperadminDataServiceDeps {
  db: Firestore;
  projectId?: string | null;
  serializeValue: (value: unknown) => unknown;
  quotaTracker?: QuotaBackoffTracker;
  cache?: BoundedReadCache<SuperadminDataPayload>;
  log?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

const SUPERADMIN_CACHE_KEY = 'superadmin:platform-data:v1';

export function createSuperadminDataCache(): BoundedReadCache<SuperadminDataPayload> {
  return new BoundedReadCache<SuperadminDataPayload>({
    name: 'superadmin-platform-data',
    ttlMs: Number(process.env.SUPERADMIN_DATA_CACHE_TTL_MS || 30_000),
    staleWhileErrorTtlMs: Number(process.env.SUPERADMIN_DATA_STALE_TTL_MS || 300_000),
    maxEntries: 5,
  });
}

export async function loadSuperadminPlatformData(
  deps: SuperadminDataServiceDeps,
  options?: { correlationId?: string; bypassCache?: boolean },
): Promise<
  | { status: 200; body: SuperadminDataPayload; cacheStatus: CacheHitStatus }
  | { status: 503; body: Record<string, unknown>; cacheStatus: CacheHitStatus }
  | { status: 500; body: Record<string, unknown>; cacheStatus: CacheHitStatus }
> {
  const startedAt = Date.now();
  const correlationId = options?.correlationId;
  const quotaTracker = deps.quotaTracker ?? sharedFirestoreQuotaTracker;
  const cache = deps.cache ?? createSuperadminDataCache();

  if (!options?.bypassCache) {
    const fresh = cache.getFresh(SUPERADMIN_CACHE_KEY);
    if (fresh) {
      deps.log?.('info', 'Superadmin platform data cache hit', {
        correlationId,
        cacheStatus: 'HIT',
        latencyMs: Date.now() - startedAt,
      });
      return {
        status: 200,
        body: { ...fresh, cacheStatus: 'HIT', stale: false },
        cacheStatus: 'HIT',
      };
    }
  }

  const serveStaleOrUnavailable = (reason: 'backoff' | 'quota_error', errMsg?: string) => {
    const stale = cache.getStale(SUPERADMIN_CACHE_KEY);
    if (stale) {
      deps.log?.('warn', 'Serving bounded stale superadmin platform data during Firestore quota backoff', {
        correlationId,
        reason,
        cacheStatus: 'STALE',
        staleAgeMs: stale.ageMs,
        latencyMs: Date.now() - startedAt,
      });
      return {
        status: 200 as const,
        body: { ...stale.value, cacheStatus: 'STALE' as const, stale: true },
        cacheStatus: 'STALE' as const,
      };
    }
    return {
      status: 503 as const,
      body: {
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        retryable: true,
        backoffUntil: new Date(quotaTracker.getBackoffUntil()).toISOString(),
        error: errMsg || 'Platform data temporarily unavailable due to database quota limits. Please retry shortly.',
      },
      cacheStatus: 'MISS' as const,
    };
  };

  if (quotaTracker.isBackedOff()) {
    return serveStaleOrUnavailable('backoff');
  }

  let readCount = 0;
  try {
    const payload = await cache.loadDeduped(SUPERADMIN_CACHE_KEY, async () => {
      const [tenantsSnap, leadsSnap, releasesSnap, funnelSnap] = await Promise.all([
        deps.db.collection('tenants').get(),
        deps.db.collection('salesPipeline').get(),
        deps.db.collection('release_notes').get(),
        deps.db.doc('platform_analytics/lead_funnel').get().catch(() => null),
      ]);
      readCount += 4;

      const tenants: Record<string, unknown>[] = tenantsSnap.docs
        .map((d): Record<string, unknown> => ({
          id: d.id,
          ...(deps.serializeValue(d.data()) as Record<string, unknown>),
        }))
        .sort((a, b) => compareTimestampsDesc(a.createdAt, b.createdAt));

      const leads: Record<string, unknown>[] = leadsSnap.docs
        .map((d): Record<string, unknown> => ({
          id: d.id,
          ...(deps.serializeValue(d.data()) as Record<string, unknown>),
        }))
        .sort((a, b) => compareTimestampsDesc(a.createdAt, b.createdAt));

      const releases = releasesSnap.docs
        .map((d) => ({ id: d.id, ...(deps.serializeValue(d.data()) as Record<string, unknown>) }))
        .sort((a, b) =>
          String((b as { version?: string }).version ?? '').localeCompare(
            String((a as { version?: string }).version ?? ''),
            undefined,
            { numeric: true, sensitivity: 'base' },
          ),
        );

      const analyticsByTenantId: Record<string, { totalOrders: number; totalRevenue: number }> = {};
      const tenantIds = tenants
        .map((tenant) => String((tenant as { id?: string }).id ?? ''))
        .filter(Boolean);
      const ANALYTICS_CHUNK = 100;
      for (let i = 0; i < tenantIds.length; i += ANALYTICS_CHUNK) {
        const chunk = tenantIds.slice(i, i + ANALYTICS_CHUNK);
        const refs = chunk.map((id) => deps.db.doc(`tenants/${id}/analytics/overview`));
        const snaps = refs.length ? await deps.db.getAll(...refs) : [];
        readCount += refs.length;
        snaps.forEach((analyticsSnap, idx) => {
          const tenantId = chunk[idx];
          const data = analyticsSnap.exists
            ? (deps.serializeValue(analyticsSnap.data()) as Record<string, unknown>)
            : {};
          analyticsByTenantId[tenantId] = {
            totalOrders: Number(data.totalOrders ?? 0),
            totalRevenue: Number(data.totalRevenue ?? 0),
          };
        });
      }

      const metrics = computePlatformSuperadminMetrics(tenants, analyticsByTenantId);

      const pendingKyc = tenants
        .filter((tenant) => {
          const kyc = (tenant as { kyc?: { status?: string; verificationLevel?: number } }).kyc;
          return kyc?.status === 'pending_verification' || kyc?.verificationLevel === 1;
        })
        .map((tenant) => {
          const row = tenant as {
            id?: string;
            slug?: string;
            name?: string;
            status?: string;
            kyc?: Record<string, unknown>;
            fssai?: unknown;
            updatedAt?: unknown;
          };
          return {
            tenantId: String(row.id ?? ''),
            slug: String(row.slug ?? row.id ?? ''),
            name: String(row.name ?? row.slug ?? row.id ?? ''),
            status: String(row.status ?? ''),
            kyc: row.kyc ?? {},
            fssai: row.fssai,
            updatedAt: row.updatedAt,
          };
        });

      const funnelRaw =
        funnelSnap && funnelSnap.exists
          ? (deps.serializeValue(funnelSnap.data()) as Record<string, unknown>)
          : {};
      const leadStatus = (l: Record<string, unknown>) =>
        String(l.status ?? l.stage ?? 'NEW').toUpperCase();
      const leadFunnel: LeadFunnelCounts = {
        website_visit: Number(funnelRaw.website_visit ?? 0),
        widget_open: Number(funnelRaw.widget_open ?? 0),
        conversation_start: Number(funnelRaw.conversation_start ?? 0),
        conversation_complete: Number(funnelRaw.conversation_complete ?? 0),
        business_qualified: Number(funnelRaw.business_qualified ?? 0),
        mobile_collected: Number(funnelRaw.mobile_collected ?? 0),
        consent_granted: Number(funnelRaw.consent_granted ?? 0),
        leads_registered: leads.length,
        demos_scheduled: leads.filter((l) => leadStatus(l) === 'DEMO_SCHEDULED').length,
        demos_completed: leads.filter((l) => leadStatus(l) === 'DEMO_COMPLETED').length,
        onboardings_started: leads.filter((l) => leadStatus(l) === 'ONBOARDING').length,
        customers_converted: leads.filter((l) => leadStatus(l) === 'CONVERTED').length,
      };

      return {
        success: true as const,
        tenants,
        leads,
        releases,
        metrics,
        pendingKyc,
        leadFunnel,
        projectId: deps.projectId ?? null,
        syncedAt: new Date().toISOString(),
      };
    });

    quotaTracker.noteSuccess('superadmin-data', correlationId);
    deps.log?.('info', 'Superadmin platform data loaded', {
      correlationId,
      cacheStatus: 'MISS',
      readCount,
      tenantCount: payload.tenants.length,
      latencyMs: Date.now() - startedAt,
    });

    return {
      status: 200,
      body: { ...payload, cacheStatus: 'MISS', stale: false },
      cacheStatus: 'MISS',
    };
  } catch (err: unknown) {
    if (isFirestoreQuotaError(err)) {
      quotaTracker.noteQuotaExceeded('superadmin-data', correlationId);
      return serveStaleOrUnavailable('quota_error');
    }
    const message = err instanceof Error ? err.message : 'Failed to load platform data';
    deps.log?.('error', 'Superadmin data fetch failed', {
      correlationId,
      error: message,
      latencyMs: Date.now() - startedAt,
    });
    return {
      status: 500,
      body: { success: false, error: message },
      cacheStatus: 'MISS',
    };
  }
}
