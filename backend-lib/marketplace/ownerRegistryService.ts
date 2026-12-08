import type { Firestore } from 'firebase-admin/firestore';
import { BoundedReadCache, type CacheHitStatus } from '../shared/boundedReadCache.js';
import {
  isFirestoreQuotaError,
  sharedFirestoreQuotaTracker,
  type QuotaBackoffTracker,
} from '../shared/firestoreQuotaBackoff.js';
import {
  compareTimestampsDesc,
  normalizeTimestampToMillis,
} from '../shared/timestampNormalization.js';

export type RelationshipIssueCode =
  | 'MISSING_OWNER_PROFILE'
  | 'ORPHANED_TENANT_REFERENCE'
  | 'TENANT_MISSING_OWNER_REF'
  | 'OWNER_MISSING_TENANT_REF'
  | 'OWNER_REFERENCE_MISMATCH'
  | 'TENANT_SLUG_ID_MISMATCH';

export interface RegistryOwnerSummary {
  uid: string;
  profileDocId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  role: string | null;
  referralCode: string | null;
  createdAt: string | null;
  createdAtMs: number;
  ownedTenantIds: string[];
}

export interface RegistryTenantSummary {
  canonicalTenantId: string;
  name: string | null;
  slug: string | null;
  ownerReference: {
    ownerId: string | null;
    ownerUid: string | null;
    ownerEmail: string | null;
  };
  status: string | null;
  storeStatus: string | null;
  createdAt: string | null;
  createdAtMs: number;
  subscriptionPlan: string | null;
  subscriptionStatus: string | null;
  trialExpiresAt: string | null;
  kycVerificationLevel: number | null;
  kycStatus: string | null;
  emailVerificationStatus: string | null;
  mobileVerificationStatus: string | null;
}

export interface RegistryRelationship {
  ownerProfileExists: boolean;
  tenantExists: boolean;
  ownerReferencesTenant: boolean;
  tenantReferencesOwner: boolean;
  isConsistent: boolean;
  issues: RelationshipIssueCode[];
}

export interface OwnerRegistryEntry {
  entryId: string;
  owner: RegistryOwnerSummary | null;
  tenant: RegistryTenantSummary | null;
  linkedTenantsCount: number;
  relationship: RegistryRelationship;
}

export interface OwnerRegistrySummaryMetrics {
  totalOwners: number;
  totalTenants: number;
  totalLinkedTenants: number;
  activeTenants: number;
  trialingSubscriptions: number;
  pendingKyc: number;
  relationshipInconsistencies: number;
}

export interface OwnerRegistryPayload {
  success: true;
  entries: OwnerRegistryEntry[];
  owners: Array<RegistryOwnerSummary & { tenants: RegistryTenantSummary[]; relationshipIssues: RelationshipIssueCode[] }>;
  summary: OwnerRegistrySummaryMetrics;
  projectId: string | null;
  syncedAt: string;
  cacheStatus?: CacheHitStatus;
  stale?: boolean;
}

export interface OwnerRegistryServiceDeps {
  db: Firestore;
  projectId?: string | null;
  quotaTracker?: QuotaBackoffTracker;
  cache?: BoundedReadCache<OwnerRegistryPayload>;
  log?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

const OWNER_REGISTRY_CACHE_KEY = 'superadmin:owner-registry:v1';

export function createOwnerRegistryCache(): BoundedReadCache<OwnerRegistryPayload> {
  return new BoundedReadCache<OwnerRegistryPayload>({
    name: 'superadmin-owner-registry',
    ttlMs: Number(process.env.OWNER_REGISTRY_CACHE_TTL_MS || 30_000),
    staleWhileErrorTtlMs: Number(process.env.OWNER_REGISTRY_STALE_TTL_MS || 300_000),
    maxEntries: 5,
  });
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function toIsoOrNull(value: unknown): { iso: string | null; ms: number } {
  const ms = normalizeTimestampToMillis(value);
  if (ms <= 0) return { iso: null, ms: 0 };
  return { iso: new Date(ms).toISOString(), ms };
}

function normalizeOwnerDoc(docId: string, data: Record<string, unknown>): RegistryOwnerSummary {
  const uid = asNonEmptyString(data.uid) ?? asNonEmptyString(data.userId) ?? docId;
  const { iso, ms } = toIsoOrNull(data.createdAt);
  const ownedIds = new Set<string>();
  if (Array.isArray(data.ownedTenantIds)) {
    for (const id of data.ownedTenantIds) {
      const clean = asNonEmptyString(id);
      if (clean) ownedIds.add(clean);
    }
  }
  const singleTenantId = asNonEmptyString(data.tenantId);
  if (singleTenantId && data.role === 'owner') {
    ownedIds.add(singleTenantId);
  }

  return {
    uid,
    profileDocId: docId,
    name: asNonEmptyString(data.name) ?? asNonEmptyString(data.displayName),
    email: asNonEmptyString(data.email),
    phone: asNonEmptyString(data.phone) ?? asNonEmptyString(data.phoneNumber),
    role: asNonEmptyString(data.role),
    referralCode: asNonEmptyString(data.referralCode),
    createdAt: iso,
    createdAtMs: ms,
    ownedTenantIds: Array.from(ownedIds),
  };
}

function normalizeTenantDoc(docId: string, data: Record<string, unknown>): RegistryTenantSummary {
  const { iso, ms } = toIsoOrNull(data.createdAt);
  const sub = (data.subscription && typeof data.subscription === 'object'
    ? data.subscription
    : {}) as Record<string, unknown>;
  const kyc = (data.kyc && typeof data.kyc === 'object' ? data.kyc : {}) as Record<string, unknown>;

  const trialRaw = sub.trialExpiresAt ?? data.trialEndsAt;
  const trialIso = toIsoOrNull(trialRaw).iso;

  return {
    canonicalTenantId: docId,
    name: asNonEmptyString(data.name),
    slug: asNonEmptyString(data.slug),
    ownerReference: {
      ownerId: asNonEmptyString(data.ownerId),
      ownerUid: asNonEmptyString(data.ownerUid),
      ownerEmail: asNonEmptyString(data.ownerEmail),
    },
    status: asNonEmptyString(data.status),
    storeStatus: asNonEmptyString(data.storeStatus),
    createdAt: iso,
    createdAtMs: ms,
    subscriptionPlan: asNonEmptyString(sub.planId) ?? asNonEmptyString(data.planId),
    subscriptionStatus: asNonEmptyString(sub.status) ?? asNonEmptyString(data.subscriptionStatus),
    trialExpiresAt: trialIso,
    kycVerificationLevel: typeof kyc.verificationLevel === 'number' ? kyc.verificationLevel : null,
    kycStatus: asNonEmptyString(kyc.status),
    emailVerificationStatus: asNonEmptyString(kyc.emailVerificationStatus),
    mobileVerificationStatus: asNonEmptyString(kyc.mobileVerificationStatus),
  };
}

function evaluateRelationship(
  owner: RegistryOwnerSummary | null,
  tenant: RegistryTenantSummary | null,
): RegistryRelationship {
  const issues: RelationshipIssueCode[] = [];
  const ownerProfileExists = owner !== null;
  const tenantExists = tenant !== null;

  const ownerReferencesTenant = Boolean(
    owner && tenant && owner.ownedTenantIds.includes(tenant.canonicalTenantId),
  );

  const tenantRefIds = tenant
    ? [tenant.ownerReference.ownerId, tenant.ownerReference.ownerUid].filter((v): v is string => Boolean(v))
    : [];
  const tenantReferencesOwner = Boolean(
    owner && tenant && tenantRefIds.some((refId) => refId === owner.uid || refId === owner.profileDocId),
  );

  if (!ownerProfileExists && tenantExists) {
    issues.push('MISSING_OWNER_PROFILE');
  }
  if (ownerProfileExists && !tenantExists) {
    issues.push('ORPHANED_TENANT_REFERENCE');
  }
  if (ownerProfileExists && tenantExists) {
    if (tenantRefIds.length === 0) {
      issues.push('TENANT_MISSING_OWNER_REF');
    } else if (!tenantReferencesOwner) {
      issues.push('OWNER_REFERENCE_MISMATCH');
    }
    if (!ownerReferencesTenant) {
      issues.push('OWNER_MISSING_TENANT_REF');
    }
  }
  if (tenant && tenant.slug && tenant.slug !== tenant.canonicalTenantId) {
    issues.push('TENANT_SLUG_ID_MISMATCH');
  }

  return {
    ownerProfileExists,
    tenantExists,
    ownerReferencesTenant,
    tenantReferencesOwner,
    isConsistent: issues.length === 0,
    issues,
  };
}

export async function loadOwnerRegistryData(
  deps: OwnerRegistryServiceDeps,
  options?: { correlationId?: string; bypassCache?: boolean },
): Promise<
  | { status: 200; body: OwnerRegistryPayload; cacheStatus: CacheHitStatus }
  | { status: 503; body: Record<string, unknown>; cacheStatus: CacheHitStatus }
  | { status: 500; body: Record<string, unknown>; cacheStatus: CacheHitStatus }
> {
  const startedAt = Date.now();
  const correlationId = options?.correlationId;
  const quotaTracker = deps.quotaTracker ?? sharedFirestoreQuotaTracker;
  const cache = deps.cache ?? createOwnerRegistryCache();

  if (!options?.bypassCache) {
    const fresh = cache.getFresh(OWNER_REGISTRY_CACHE_KEY);
    if (fresh) {
      deps.log?.('info', 'Owner registry cache hit', {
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
    const stale = cache.getStale(OWNER_REGISTRY_CACHE_KEY);
    if (stale) {
      deps.log?.('warn', 'Serving bounded stale owner registry during Firestore quota backoff', {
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
        error: errMsg || 'Owner registry temporarily unavailable due to database quota limits. Please retry shortly.',
      },
      cacheStatus: 'MISS' as const,
    };
  };

  if (quotaTracker.isBackedOff()) {
    return serveStaleOrUnavailable('backoff');
  }

  let readCount = 0;
  try {
    const payload = await cache.loadDeduped(OWNER_REGISTRY_CACHE_KEY, async () => {
      const [tenantsSnap, privilegedUsersSnap] = await Promise.all([
        deps.db.collection('tenants').get(),
        deps.db.collection('users').where('role', 'in', ['owner', 'admin', 'superadmin']).get(),
      ]);
      readCount += 2;

      const tenantMap = new Map<string, RegistryTenantSummary>();
      for (const doc of tenantsSnap.docs) {
        tenantMap.set(doc.id, normalizeTenantDoc(doc.id, (doc.data() ?? {}) as Record<string, unknown>));
      }

      const ownerMap = new Map<string, RegistryOwnerSummary>();
      for (const doc of privilegedUsersSnap.docs) {
        ownerMap.set(doc.id, normalizeOwnerDoc(doc.id, (doc.data() ?? {}) as Record<string, unknown>));
      }

      // Fetch any owner UIDs referenced by tenants that weren't in the privileged role query
      const missingOwnerRefs = new Set<string>();
      for (const tenant of tenantMap.values()) {
        const refId = tenant.ownerReference.ownerId ?? tenant.ownerReference.ownerUid;
        if (refId && !ownerMap.has(refId)) {
          missingOwnerRefs.add(refId);
        }
      }

      if (missingOwnerRefs.size > 0 && typeof deps.db.getAll === 'function') {
        const refIds = Array.from(missingOwnerRefs);
        const CHUNK = 100;
        for (let i = 0; i < refIds.length; i += CHUNK) {
          const slice = refIds.slice(i, i + CHUNK);
          const docRefs = slice.map((uid) => deps.db.doc(`users/${uid}`));
          const snaps = await deps.db.getAll(...docRefs);
          readCount += docRefs.length;
          snaps.forEach((snap) => {
            if (snap.exists) {
              ownerMap.set(snap.id, normalizeOwnerDoc(snap.id, (snap.data() ?? {}) as Record<string, unknown>));
            }
          });
        }
      }

      const entries: OwnerRegistryEntry[] = [];
      const seenPairs = new Set<string>();

      const addPair = (owner: RegistryOwnerSummary | null, tenant: RegistryTenantSummary | null) => {
        const pairKey = `${owner?.uid ?? 'none'}::${tenant?.canonicalTenantId ?? 'none'}`;
        if (seenPairs.has(pairKey)) return;
        seenPairs.add(pairKey);
        entries.push({
          entryId: pairKey,
          owner,
          tenant,
          linkedTenantsCount: owner ? owner.ownedTenantIds.length : 0,
          relationship: evaluateRelationship(owner, tenant),
        });
      };

      // 1. Link every owner (with role==='owner' or ownedTenantIds) to their referenced tenants
      for (const owner of ownerMap.values()) {
        const isOwnerAccount = owner.role === 'owner' || owner.ownedTenantIds.length > 0;
        if (!isOwnerAccount) continue;
        if (owner.ownedTenantIds.length === 0) {
          addPair(owner, null);
        } else {
          for (const tid of owner.ownedTenantIds) {
            addPair(owner, tenantMap.get(tid) ?? null);
          }
        }
      }

      // 2. Link any tenants whose ownerId/ownerUid points to an owner not yet paired
      for (const tenant of tenantMap.values()) {
        const refId = tenant.ownerReference.ownerId ?? tenant.ownerReference.ownerUid;
        const matchedOwner = refId ? (ownerMap.get(refId) ?? null) : null;
        const alreadyPaired = entries.some((e) => e.tenant?.canonicalTenantId === tenant.canonicalTenantId);
        if (!alreadyPaired) {
          addPair(matchedOwner, tenant);
        }
      }

      // Sort newest registrations first (supporting ISO strings and Firestore Timestamps)
      entries.sort((a, b) => {
        const aTime = Math.max(a.tenant?.createdAtMs ?? 0, a.owner?.createdAtMs ?? 0);
        const bTime = Math.max(b.tenant?.createdAtMs ?? 0, b.owner?.createdAtMs ?? 0);
        return compareTimestampsDesc(aTime, bTime);
      });

      const ownersList = Array.from(ownerMap.values())
        .filter((o) => o.role === 'owner' || o.ownedTenantIds.length > 0)
        .map((o) => {
          const linkedTenants = o.ownedTenantIds
            .map((tid) => tenantMap.get(tid))
            .filter((t): t is RegistryTenantSummary => Boolean(t));
          const issues = new Set<RelationshipIssueCode>();
          for (const e of entries) {
            if (e.owner?.uid === o.uid) {
              e.relationship.issues.forEach((iss) => issues.add(iss));
            }
          }
          return {
            ...o,
            tenants: linkedTenants,
            relationshipIssues: Array.from(issues),
          };
        })
        .sort((a, b) => compareTimestampsDesc(a.createdAtMs, b.createdAtMs));

      const allTenants = Array.from(tenantMap.values());
      const summary: OwnerRegistrySummaryMetrics = {
        totalOwners: ownersList.length,
        totalTenants: allTenants.length,
        totalLinkedTenants: entries.filter((e) => e.owner && e.tenant).length,
        activeTenants: allTenants.filter((t) => t.status === 'active').length,
        trialingSubscriptions: allTenants.filter((t) => t.subscriptionStatus === 'trialing').length,
        pendingKyc: allTenants.filter(
          (t) => t.kycStatus === 'pending_verification' || t.kycVerificationLevel === 1 || t.kycVerificationLevel === 0,
        ).length,
        relationshipInconsistencies: entries.filter((e) => !e.relationship.isConsistent).length,
      };

      return {
        success: true as const,
        entries,
        owners: ownersList,
        summary,
        projectId: deps.projectId ?? null,
        syncedAt: new Date().toISOString(),
      };
    });

    quotaTracker.noteSuccess('owner-registry', correlationId);
    deps.log?.('info', 'Owner registry loaded', {
      correlationId,
      cacheStatus: 'MISS',
      readCount,
      entryCount: payload.entries.length,
      latencyMs: Date.now() - startedAt,
    });

    return {
      status: 200,
      body: { ...payload, cacheStatus: 'MISS', stale: false },
      cacheStatus: 'MISS',
    };
  } catch (err: unknown) {
    if (isFirestoreQuotaError(err)) {
      quotaTracker.noteQuotaExceeded('owner-registry', correlationId);
      return serveStaleOrUnavailable('quota_error');
    }
    const message = err instanceof Error ? err.message : 'Failed to load owner registry';
    deps.log?.('error', 'Owner registry fetch failed', {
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
