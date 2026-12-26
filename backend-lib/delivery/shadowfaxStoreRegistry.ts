/**
 * Server-managed Shadowfax Store Registry & Hybrid Mode Resolver.
 *
 * `store_code` is assigned by Shadowfax and managed exclusively by platform
 * administrators. Restaurant owners cannot fabricate or cross-select another
 * tenant's `store_code`.
 */

import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import {
  resolveShadowfaxRuntimeConfig,
  shadowfaxProductConfigured,
  type ShadowfaxEnvironment,
  type ShadowfaxHyperlocalMode,
  type ShadowfaxRuntimeConfig,
} from './shadowfaxClient.js';

export type ShadowfaxStoreRegistrationStatus =
  | 'unregistered'
  | 'pending_verification'
  | 'registered'
  | 'disabled';

export interface ShadowfaxStoreRegistryRecord {
  readonly tenantId: string;
  readonly restaurantId: string;
  readonly outletId: string;
  readonly shadowfaxStoreCode: string | null;
  readonly environment: ShadowfaxEnvironment;
  readonly integrationMode: ShadowfaxHyperlocalMode;
  readonly registrationStatus: ShadowfaxStoreRegistrationStatus;
  readonly enabled: boolean;
  readonly pickupAddress?: string;
  readonly pickupLat?: number;
  readonly pickupLng?: number;
  readonly stagingVerifiedAt: string | null;
  readonly productionVerifiedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const SHADOWFAX_STORE_REGISTRY_COLLECTION = 'shadowfax_store_registry';

export function buildStoreRegistryDocId(tenantId: string, outletId: string = 'default'): string {
  return `${tenantId.trim()}__${outletId.trim() || 'default'}`;
}

export async function getShadowfaxStoreMapping(
  db: Firestore,
  tenantId: string,
  outletId: string = 'default',
): Promise<ShadowfaxStoreRegistryRecord | null> {
  const docId = buildStoreRegistryDocId(tenantId, outletId);
  const snap = await db.collection(SHADOWFAX_STORE_REGISTRY_COLLECTION).doc(docId).get();
  if (!snap.exists) return null;
  const data = snap.data() as Partial<ShadowfaxStoreRegistryRecord>;
  if (String(data.tenantId || '') !== tenantId) return null;
  return {
    tenantId,
    restaurantId: String(data.restaurantId || tenantId),
    outletId: String(data.outletId || outletId),
    shadowfaxStoreCode: typeof data.shadowfaxStoreCode === 'string' && data.shadowfaxStoreCode.trim()
      ? data.shadowfaxStoreCode.trim()
      : null,
    environment: data.environment === 'production' ? 'production' : 'staging',
    integrationMode: data.integrationMode === 'dedicated_store' ? 'dedicated_store' : 'marketplace',
    registrationStatus: (data.registrationStatus as ShadowfaxStoreRegistrationStatus) || 'unregistered',
    enabled: Boolean(data.enabled),
    pickupAddress: typeof data.pickupAddress === 'string' ? data.pickupAddress : undefined,
    pickupLat: typeof data.pickupLat === 'number' ? data.pickupLat : undefined,
    pickupLng: typeof data.pickupLng === 'number' ? data.pickupLng : undefined,
    stagingVerifiedAt: typeof data.stagingVerifiedAt === 'string' ? data.stagingVerifiedAt : null,
    productionVerifiedAt: typeof data.productionVerifiedAt === 'string' ? data.productionVerifiedAt : null,
    createdAt: typeof data.createdAt === 'string' ? data.createdAt : new Date().toISOString(),
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : new Date().toISOString(),
  };
}

export async function upsertShadowfaxStoreMapping(
  db: Firestore,
  _fieldValue: typeof FieldValue,
  input: {
    readonly tenantId: string;
    readonly restaurantId?: string;
    readonly outletId?: string;
    readonly shadowfaxStoreCode: string | null;
    readonly environment: ShadowfaxEnvironment;
    readonly integrationMode: ShadowfaxHyperlocalMode;
    readonly registrationStatus: ShadowfaxStoreRegistrationStatus;
    readonly enabled: boolean;
    readonly pickupAddress?: string;
    readonly pickupLat?: number;
    readonly pickupLng?: number;
    readonly stagingVerifiedAt?: string | null;
    readonly productionVerifiedAt?: string | null;
  },
): Promise<ShadowfaxStoreRegistryRecord> {
  const outletId = input.outletId?.trim() || 'default';
  const docId = buildStoreRegistryDocId(input.tenantId, outletId);
  const ref = db.collection(SHADOWFAX_STORE_REGISTRY_COLLECTION).doc(docId);
  const existing = await ref.get();
  const nowIso = new Date().toISOString();
  const existingData = existing.exists ? (existing.data() as Partial<ShadowfaxStoreRegistryRecord>) : undefined;

  const record: ShadowfaxStoreRegistryRecord = {
    tenantId: input.tenantId,
    restaurantId: input.restaurantId?.trim() || input.tenantId,
    outletId,
    shadowfaxStoreCode: input.shadowfaxStoreCode?.trim() || null,
    environment: input.environment,
    integrationMode: input.integrationMode,
    registrationStatus: input.registrationStatus,
    enabled: input.enabled,
    ...(input.pickupAddress ? { pickupAddress: input.pickupAddress } : {}),
    ...(typeof input.pickupLat === 'number' ? { pickupLat: input.pickupLat } : {}),
    ...(typeof input.pickupLng === 'number' ? { pickupLng: input.pickupLng } : {}),
    stagingVerifiedAt: input.stagingVerifiedAt ?? existingData?.stagingVerifiedAt ?? null,
    productionVerifiedAt: input.productionVerifiedAt ?? existingData?.productionVerifiedAt ?? null,
    createdAt: existingData?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
  await ref.set(record, { merge: true });
  return record;
}

export interface ResolvedHybridHyperlocalMode {
  readonly mode: ShadowfaxHyperlocalMode;
  readonly storeCode: string | null;
  readonly eligible: boolean;
  readonly reason: string;
  readonly registry: ShadowfaxStoreRegistryRecord | null;
}

/**
 * Explicit hybrid selection between Dedicated Store and Marketplace.
 * Never infers mode from credential presence alone.
 */
export async function resolveShadowfaxHyperlocalModeForTenant(
  db: Firestore,
  tenantId: string,
  outletId: string = 'default',
  config: ShadowfaxRuntimeConfig = resolveShadowfaxRuntimeConfig(),
): Promise<ResolvedHybridHyperlocalMode> {
  const registry = await getShadowfaxStoreMapping(db, tenantId, outletId);

  if (registry?.integrationMode === 'dedicated_store') {
    if (!registry.enabled || registry.registrationStatus !== 'registered' || !registry.shadowfaxStoreCode) {
      return {
        mode: 'dedicated_store',
        storeCode: registry.shadowfaxStoreCode,
        eligible: false,
        reason: 'Outlet Dedicated Store registration is incomplete, disabled, or missing store_code.',
        registry,
      };
    }
    if (registry.environment !== config.environment) {
      return {
        mode: 'dedicated_store',
        storeCode: registry.shadowfaxStoreCode,
        eligible: false,
        reason: `Outlet store_code is registered for ${registry.environment}, but runtime is ${config.environment}.`,
        registry,
      };
    }
    if (!shadowfaxProductConfigured('dedicated_store', config)) {
      return {
        mode: 'dedicated_store',
        storeCode: registry.shadowfaxStoreCode,
        eligible: false,
        reason: 'Platform Dedicated Store API token is not configured for this environment.',
        registry,
      };
    }
    return {
      mode: 'dedicated_store',
      storeCode: registry.shadowfaxStoreCode,
      eligible: true,
      reason: 'Registered Dedicated Store outlet ready.',
      registry,
    };
  }

  // Marketplace mode (explicit or default for unregistered/multi-pickup restaurants)
  if (!shadowfaxProductConfigured('hyperlocal', config)) {
    return {
      mode: 'marketplace',
      storeCode: null,
      eligible: false,
      reason: 'Platform Shadowfax Hyperlocal Marketplace credentials are not configured.',
      registry,
    };
  }

  return {
    mode: 'marketplace',
    storeCode: null,
    eligible: true,
    reason: 'Shadowfax Hyperlocal Marketplace ready.',
    registry,
  };
}
