import type { Firestore, FieldValue } from 'firebase-admin/firestore';
import { encodeGeohashPoint, toGeohashPrefix } from '../shared/serverBundleHelpers.js';
import { isMarketplaceVisibleTenant } from './marketplaceVisibility.js';

const GEO_INDEX_PREFIXES = [6, 5] as const;
const FIRESTORE_BATCH_LIMIT = 400;

type GeoIndexMutation =
  | { readonly type: 'delete'; readonly ref: any }
  | { readonly type: 'set'; readonly ref: any; readonly data: Record<string, unknown> };

function resolveTenantCoordinates(
  raw: Record<string, unknown>,
): { lat: number; lng: number } | null {
  const location = raw.location as Record<string, unknown> | undefined;
  if (!location) return null;

  const toCoordinate = (value: unknown): number | undefined => {
    if (typeof value === 'string' && value.trim() === '') return undefined;
    if (typeof value !== 'number' && typeof value !== 'string') return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const lat = toCoordinate(location.lat);
  const lng = toCoordinate(location.lng);

  if (
    lat === undefined ||
    lng === undefined ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180 ||
    (lat === 0 && lng === 0)
  ) {
    return null;
  }

  return { lat, lng };
}

/**
 * Always derive the index from the current coordinate pair.
 * tenants.location.geohash can be stale when older owner clients update only
 * lat/lng, so it must never be treated as authoritative.
 */
function resolveTenantGeohash(
  raw: Record<string, unknown>,
  coordinates: { lat: number; lng: number },
): string | null {
  const encoded = encodeGeohashPoint(coordinates, 7);
  return encoded.ok ? encoded.value.toLowerCase() : null;
}

async function commitGeoIndexMutations(
  db: Firestore,
  mutations: readonly GeoIndexMutation[],
): Promise<void> {
  for (let offset = 0; offset < mutations.length; offset += FIRESTORE_BATCH_LIMIT) {
    const batch = db.batch();
    for (const mutation of mutations.slice(offset, offset + FIRESTORE_BATCH_LIMIT)) {
      if (mutation.type === 'delete') {
        batch.delete(mutation.ref);
      } else {
        batch.set(mutation.ref, mutation.data, { merge: true });
      }
    }
    await batch.commit();
  }
}

export async function removeTenantGeoIndexEntries(db: Firestore, tenantId: string): Promise<void> {
  const snapshot = await db.collection('geoIndex').where('tenantId', '==', tenantId).get();
  if (snapshot.empty) return;

  await commitGeoIndexMutations(
    db,
    snapshot.docs.map((doc) => ({ type: 'delete' as const, ref: doc.ref })),
  );
}

export async function syncTenantGeoIndexEntry(
  db: Firestore,
  fieldValue: typeof FieldValue,
  tenantId: string,
  raw: Record<string, unknown>,
): Promise<void> {
  if (!isMarketplaceVisibleTenant(raw)) {
    await removeTenantGeoIndexEntries(db, tenantId);
    return;
  }

  const coordinates = resolveTenantCoordinates(raw);
  if (!coordinates) {
    await removeTenantGeoIndexEntries(db, tenantId);
    return;
  }

  const geohash = resolveTenantGeohash(raw, coordinates);
  if (!geohash) {
    await removeTenantGeoIndexEntries(db, tenantId);
    return;
  }

  const slug = typeof raw.slug === 'string' ? raw.slug : tenantId;
  const name = typeof raw.name === 'string' ? raw.name : slug;
  const prefixes = [...new Set(
    GEO_INDEX_PREFIXES
      .map((precision) => toGeohashPrefix(geohash, precision))
      .filter((prefix): prefix is string => Boolean(prefix)),
  )];
  const desiredDocumentIds = new Set(prefixes.map((prefix) => `${prefix}_${tenantId}`));

  // Remove entries from the previous kitchen location before/while writing
  // the new prefixes. Without this, moved kitchens can remain discoverable
  // near their old coordinates and fail to appear around their new location.
  const existing = await db.collection('geoIndex').where('tenantId', '==', tenantId).get();
  const mutations: GeoIndexMutation[] = [];

  for (const doc of existing.docs) {
    if (!desiredDocumentIds.has(doc.id)) {
      mutations.push({ type: 'delete', ref: doc.ref });
    }
  }

  for (const prefix of prefixes) {
    const docId = `${prefix}_${tenantId}`;
    mutations.push({
      type: 'set',
      ref: db.collection('geoIndex').doc(docId),
      data: {
        geohashPrefix: prefix,
        geohash,
        branchId: tenantId,
        tenantId,
        status: 'active',
        name,
        slug,
        coordinates,
        updatedAt: fieldValue.serverTimestamp(),
      },
    });
  }

  await commitGeoIndexMutations(db, mutations);
}
