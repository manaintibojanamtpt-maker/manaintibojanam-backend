import type { Firestore } from 'firebase-admin/firestore';
import { parseFirestoreTenant } from './projectFoodMenuV1.js';
import { BoundedReadCache } from '../shared/boundedReadCache.js';

const slugToCanonicalIdByDb = new WeakMap<object, BoundedReadCache<string>>();

function getSlugIndexCache(db: Firestore): BoundedReadCache<string> {
  let cache = slugToCanonicalIdByDb.get(db as unknown as object);
  if (!cache) {
    cache = new BoundedReadCache<string>({
      name: 'tenant-slug-index',
      ttlMs: Number(process.env.TENANT_SLUG_CACHE_TTL_MS || 60_000),
      staleWhileErrorTtlMs: Number(process.env.TENANT_SLUG_CACHE_TTL_MS || 60_000),
      maxEntries: 500,
    });
    slugToCanonicalIdByDb.set(db as unknown as object, cache);
  }
  return cache;
}

export interface LoadTenantOptions {
  onRead?: () => void;
}

export async function loadTenantDocBySlug(
  db: Firestore,
  slug: string,
  options?: LoadTenantOptions,
) {
  const trimmed = String(slug || '').trim();
  if (!trimmed) return null;

  const trackRead = () => {
    options?.onRead?.();
  };

  const slugCache = getSlugIndexCache(db);
  const cachedCanonicalId = slugCache.getFresh(trimmed);
  if (cachedCanonicalId && cachedCanonicalId !== trimmed) {
    trackRead();
    const cachedDoc = await db.collection('tenants').doc(cachedCanonicalId).get();
    if (cachedDoc.exists) return cachedDoc;
    slugCache.delete(trimmed);
  }

  trackRead();
  const direct = await db.collection('tenants').doc(trimmed).get();
  if (direct.exists) {
    slugCache.set(trimmed, direct.id);
    return direct;
  }

  const stripped = trimmed.replace(/^obr_/, '');
  if (stripped !== trimmed) {
    trackRead();
    const strippedDoc = await db.collection('tenants').doc(stripped).get();
    if (strippedDoc.exists) {
      slugCache.set(trimmed, strippedDoc.id);
      return strippedDoc;
    }
  }

  trackRead();
  const query = await db.collection('tenants').where('slug', '==', stripped).limit(1).get();
  if (!query.empty) {
    slugCache.set(trimmed, query.docs[0].id);
    return query.docs[0];
  }

  if (stripped !== trimmed) {
    trackRead();
    const origQuery = await db.collection('tenants').where('slug', '==', trimmed).limit(1).get();
    if (!origQuery.empty) {
      slugCache.set(trimmed, origQuery.docs[0].id);
      return origQuery.docs[0];
    }
  }

  trackRead();
  const mpQuery = await db.collection('tenants').where('marketplace.publicRestaurantId', '==', trimmed).limit(1).get();
  if (!mpQuery.empty) {
    slugCache.set(trimmed, mpQuery.docs[0].id);
    return mpQuery.docs[0];
  }

  return null;
}

export async function loadTenantBySlug(
  db: Firestore,
  slug: string,
  options?: LoadTenantOptions,
) {
  const doc = await loadTenantDocBySlug(db, slug, options);
  if (!doc) return null;
  return {
    tenant: parseFirestoreTenant(doc.id, doc.data() as Record<string, unknown>),
    raw: doc.data() as Record<string, unknown>,
  };
}
