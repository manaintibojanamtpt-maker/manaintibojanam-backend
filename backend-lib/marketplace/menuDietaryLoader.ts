import type { Firestore } from 'firebase-admin/firestore';
import { queryMenuForTenant } from './menuTenantQuery.js';

export type DishDietaryRawClassification = 'veg' | 'non-veg' | 'unknown';

const MENU_DIETARY_CACHE_TTL_MS = 60_000;
const menuDietaryCache = new Map<
  string,
  { types: DishDietaryRawClassification[]; expiresAt: number }
>();

export function clearMenuDietaryCacheForTests(): void {
  menuDietaryCache.clear();
}

export function isActivePublishedMenuDoc(raw: Record<string, unknown>): boolean {
  if (raw.deleted === true) return false;
  if (raw.active === false || raw.isActive === false) return false;
  if (raw.published === false || raw.isPublished === false) return false;
  if (typeof raw.status === 'string') {
    const status = raw.status.trim().toLowerCase();
    if (status === 'draft' || status === 'archived' || status === 'inactive' || status === 'deleted') {
      return false;
    }
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  return name.length > 0;
}

/**
 * Fail-closed dish dietary classification from raw Firestore menu item fields.
 * Never assumes an unclassified dish is vegetarian.
 */
export function classifyDishDietaryFromRaw(
  raw: Record<string, unknown>,
): DishDietaryRawClassification {
  const candidates = [raw.dietary, raw.dietaryType, raw.dietaryClassification, raw.type];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const norm = candidate.trim().toLowerCase();
    if (!norm) continue;
    if (norm === 'veg' || norm === 'pure_veg' || norm === 'pure-veg' || norm === 'vegetarian') {
      return 'veg';
    }
    if (
      norm === 'non-veg' ||
      norm === 'non_veg' ||
      norm === 'nonveg' ||
      norm === 'egg' ||
      norm === 'eggetarian'
    ) {
      return 'non-veg';
    }
  }

  if (typeof raw.isVeg === 'boolean') {
    return raw.isVeg ? 'veg' : 'non-veg';
  }
  if (typeof raw.veg === 'boolean') {
    return raw.veg ? 'veg' : 'non-veg';
  }

  return 'unknown';
}

export function extractMenuDietaryTypesFromDocs(
  docs: ReadonlyArray<Record<string, unknown>>,
): DishDietaryRawClassification[] {
  const types: DishDietaryRawClassification[] = [];
  for (const raw of docs) {
    if (!isActivePublishedMenuDoc(raw)) continue;
    types.push(classifyDishDietaryFromRaw(raw));
  }
  return types;
}

export async function loadMenuDietaryTypes(
  db: Firestore,
  tenantId: string,
  tenantSlug?: string,
): Promise<DishDietaryRawClassification[]> {
  const cacheKey = tenantId || tenantSlug || '';
  const cached = menuDietaryCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.types;
  }

  const snapshot = await queryMenuForTenant(db, tenantId, tenantSlug);
  const docs = snapshot.docs.map((doc) => (doc.data() ?? {}) as Record<string, unknown>);
  const types = extractMenuDietaryTypesFromDocs(docs);

  if (cacheKey) {
    menuDietaryCache.set(cacheKey, {
      types,
      expiresAt: Date.now() + MENU_DIETARY_CACHE_TTL_MS,
    });
  }
  return types;
}
