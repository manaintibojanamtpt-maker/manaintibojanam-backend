import type { Firestore, QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { parseFirestoreTenant, type FirestoreTenantRecord } from './projectFoodMenuV1.js';
import {
  isStoreOpenNow,
  kitchenDietaryToBadges,
  resolveDeliveryFeeForDisplay,
  resolveKitchenDietaryFromMenuTypes,
  resolveStoreTiming,
  extractTenantSyncRevision,
  mergeSyncRevisions,
  toCanonicalDietaryClassification,
  type CanonicalDietaryClassification,
  type KitchenDietaryProfile,
} from './tenantProjectionHelpers.js';
import {
  loadMenuDietaryTypes,
  type DishDietaryRawClassification,
} from './menuDietaryLoader.js';
import { isConsumerListedTenant, isMarketplaceVisibleTenant } from './marketplaceVisibility.js';
import {
  isWithinConsumerDiscoveryRadius,
  kitchenFormatLabel,
  resolveKitchenFormat,
  type KitchenFormat,
} from './kitchenFormat.js';
import {
  DEFAULT_PREP_TIME_MINUTES,
  estimateDeliveryEtaMinutes,
} from './etaEstimate.js';
import {
  loadVisibleDiscoveryProfiles,
} from './discoveryProfileWriter.js';
import { isMarketplaceGeoIndexEnabled } from './marketplaceGeoIndexPolicy.js';
import { resolveNearbyTenantIds } from './geoIndexFirestore.js';
import { resolveCustomerDistanceKm } from './customerDistance.js';
import {
  getCachedDiscoveryPool,
  getInFlightDiscoveryPool,
  setCachedDiscoveryPool,
  setInFlightDiscoveryPool,
  toDiscoveryPoolCacheKey,
} from './discoveryCache.js';
import {
  hasVisibleCustomerOffers,
  loadActivePublicCouponsByTenantIds,
  resolvePrimaryCustomerOfferLabel,
  type PublicPromoCoupon,
} from './projectPublicCoupons.js';

export type RestaurantBadge = 'veg' | 'pure_veg' | 'cloud_kitchen' | 'new' | 'offer';

export type { KitchenFormat } from './kitchenFormat.js';
export { MARKETPLACE_CONSUMER_MAX_DISTANCE_KM, resolveKitchenFormat, kitchenFormatLabel } from './kitchenFormat.js';

export interface RestaurantPublic {
  readonly restaurantId: string;
  readonly restaurantSlug: string;
  readonly displayName: string;
  readonly logoUrl?: string;
  readonly coverUrl?: string;
  readonly rating?: number;
  readonly ratingCount?: number;
  readonly cuisines: readonly string[];
  readonly priceForTwo?: number;
  readonly distanceKm?: number;
  readonly etaMinutes?: { readonly min: number; readonly max: number };
  readonly deliveryFee?: number | null;
  readonly isOpen: boolean;
  readonly badges: readonly RestaurantBadge[];
  readonly dietaryClassification?: CanonicalDietaryClassification;
  readonly kitchenFormat: KitchenFormat;
  /** Primary active offer label for customer badges — owner-authored */
  readonly offer?: string;
}

export type DiscoveryCollectionId =
  | 'nearby'
  | 'top-rated'
  | 'fast-delivery'
  | 'cloud-kitchens'
  | 'recently-added'
  | 'trending'
  | 'recommended'
  | 'breakfast'
  | 'lunch'
  | 'dinner'
  | 'late-night'
  | 'offers'
  | 'festival-specials'
  | 'popular-near-you'
  | 'new-on-orderbhojan'
  | 'healthy-choices'
  | 'family-meals'
  | 'beverages'
  | 'desserts'
  | 'featured';

export interface DiscoveryFilters {
  readonly maxDistanceKm?: number;
  readonly minRating?: number;
  readonly maxDeliveryFee?: number;
  readonly dietaryPreference?: 'pure_veg' | 'non_veg' | 'both';
  readonly vegOnly?: boolean;
  readonly cloudKitchenOnly?: boolean;
  readonly kitchenFormat?: KitchenFormat;
  readonly offersOnly?: boolean;
  readonly openNowOnly?: boolean;
  readonly cuisines?: readonly string[];
  readonly sort?: 'popularity' | 'eta' | 'distance' | 'rating' | 'newest' | 'alphabetical';
}

export interface DiscoveryPagination {
  readonly page: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly total?: number;
}

export interface DiscoveryCollection {
  readonly id: DiscoveryCollectionId;
  readonly title: string;
  readonly subtitle?: string;
  readonly restaurants: readonly RestaurantPublic[];
  readonly pagination?: DiscoveryPagination;
  readonly backedByApi: boolean;
}

export interface DiscoveryHomeResponse {
  readonly locationLabel?: string;
  readonly collections: readonly DiscoveryCollection[];
}

export interface DiscoveryRequestParams {
  readonly lat: number;
  readonly lng: number;
  readonly page?: number;
  readonly limit?: number;
  readonly filters?: DiscoveryFilters;
}

const COLLECTION_META: Record<
  DiscoveryCollectionId,
  { title: string; subtitle?: string; backedByApi: boolean; homeOrder: number }
> = {
  nearby: { title: 'Nearby Restaurants', subtitle: 'Closest to you', backedByApi: true, homeOrder: 1 },
  featured: { title: 'Featured', subtitle: 'Curated for you', backedByApi: true, homeOrder: 2 },
  'top-rated': { title: 'Top Rated', subtitle: 'Loved by foodies', backedByApi: true, homeOrder: 3 },
  trending: { title: 'Trending Now', backedByApi: true, homeOrder: 4 },
  'fast-delivery': { title: 'Fast Delivery', subtitle: 'Under 30 minutes', backedByApi: false, homeOrder: 5 },
  'cloud-kitchens': { title: 'Cloud Kitchens', subtitle: 'Delivery-only gems', backedByApi: false, homeOrder: 6 },
  offers: { title: 'Offers & Deals', backedByApi: true, homeOrder: 7 },
  recommended: { title: 'Recommended for You', backedByApi: false, homeOrder: 8 },
  'popular-near-you': { title: 'Popular Near You', backedByApi: false, homeOrder: 9 },
  'new-on-orderbhojan': { title: 'New on OrderBhojan', backedByApi: false, homeOrder: 10 },
  breakfast: { title: 'Breakfast', backedByApi: false, homeOrder: 11 },
  lunch: { title: 'Lunch Picks', backedByApi: false, homeOrder: 12 },
  dinner: { title: 'Dinner Favourites', backedByApi: false, homeOrder: 13 },
  'late-night': { title: 'Late Night', backedByApi: false, homeOrder: 14 },
  'festival-specials': { title: 'Festival Specials', backedByApi: false, homeOrder: 15 },
  'healthy-choices': { title: 'Healthy Choices', backedByApi: false, homeOrder: 16 },
  'family-meals': { title: 'Family Meals', backedByApi: false, homeOrder: 17 },
  beverages: { title: 'Beverages & Snacks', backedByApi: false, homeOrder: 18 },
  desserts: { title: 'Desserts', backedByApi: false, homeOrder: 19 },
  'recently-added': { title: 'Recently Added', backedByApi: false, homeOrder: 20 },
};

const HOME_COLLECTION_IDS = Object.entries(COLLECTION_META)
  .sort(([, a], [, b]) => a.homeOrder - b.homeOrder)
  .map(([id]) => id as DiscoveryCollectionId);

export {
  isConsumerListedTenant,
  isMarketplaceVisibleTenant,
  isMarketplaceEligibleTenant,
} from './marketplaceVisibility.js';

function firstGalleryImageUrl(marketplace: FirestoreTenantRecord['marketplace']): string | undefined {
  const gallery = marketplace?.gallery;
  if (!Array.isArray(gallery)) return undefined;
  for (const item of gallery) {
    if (item && typeof item === 'object' && typeof item.url === 'string' && item.url.trim()) {
      return item.url.trim();
    }
  }
  return undefined;
}

export function projectRestaurantPublic(
  tenant: FirestoreTenantRecord,
  raw: Record<string, unknown>,
  coords: { lat: number; lng: number },
  menuTypes?: readonly DishDietaryRawClassification[],
  promoCoupons: readonly PublicPromoCoupon[] = [],
): RestaurantPublic {
  const mp = tenant.marketplace;
  const timing = resolveStoreTiming(tenant, raw);
  const storeOpen = isStoreOpenNow(timing);
  const prepTime = tenant.deliveryConfig?.prepTime ?? DEFAULT_PREP_TIME_MINUTES;
  const cuisines = [...(mp?.cuisineTags ?? tenant.cuisineTags ?? [])];
  const explicitDietary =
    typeof raw.dietaryClassification === 'string'
      ? (raw.dietaryClassification as KitchenDietaryProfile)
      : typeof raw.kitchenDietary === 'string'
        ? (raw.kitchenDietary as KitchenDietaryProfile)
        : undefined;
  const kitchenDietary = menuTypes?.length
    ? resolveKitchenDietaryFromMenuTypes(menuTypes)
    : explicitDietary ?? 'unknown';
  const dietaryClassification = toCanonicalDietaryClassification(kitchenDietary);
  const badges: RestaurantBadge[] = [...kitchenDietaryToBadges(kitchenDietary)];
  const kitchenFormat = resolveKitchenFormat(tenant.businessType);
  if (kitchenFormat === 'cloud_kitchen') badges.push('cloud_kitchen');
  if (
    hasVisibleCustomerOffers({
      marketplaceOffers: mp?.offers,
      promoCoupons,
    })
  ) {
    badges.push('offer');
  }

  let distanceKm: number | undefined;
  let deliveryFee: number | null | undefined;
  let etaMinutes: RestaurantPublic['etaMinutes'];

  if (tenant.location) {
    const { rawKm, displayKm } = resolveCustomerDistanceKm(coords, tenant.location);
    if (rawKm != null && displayKm != null) {
      distanceKm = displayKm;
      etaMinutes = estimateDeliveryEtaMinutes(prepTime, rawKm);
      const resolvedFee = resolveDeliveryFeeForDisplay(tenant.deliveryConfig, rawKm);
      if (resolvedFee !== undefined) deliveryFee = resolvedFee;
    }
  }

  const galleryCover = firstGalleryImageUrl(mp);

  return {
    restaurantId: mp?.publicRestaurantId ?? `obr_${tenant.slug}`,
    restaurantSlug: tenant.slug,
    displayName: tenant.name,
    logoUrl: mp?.theme?.logoUrl ?? tenant.branding?.logoUrl,
    coverUrl: mp?.theme?.coverUrl ?? tenant.branding?.coverUrl ?? galleryCover,
    rating: mp?.rating,
    ratingCount: mp?.ratingCount,
    cuisines,
    priceForTwo: mp?.priceForTwo,
    distanceKm,
    etaMinutes,
    deliveryFee: deliveryFee ?? undefined,
    isOpen: storeOpen,
    badges,
    dietaryClassification,
    kitchenFormat,
    offer: resolvePrimaryCustomerOfferLabel({
      marketplaceOffers: mp?.offers,
      promoCoupons,
    }),
  };
}

function filterPoolByConsumerRadius(
  restaurants: readonly RestaurantPublic[],
): RestaurantPublic[] {
  return restaurants.filter((r) => isWithinConsumerDiscoveryRadius(r.distanceKm));
}

function mergeRestaurantPools(
  ...pools: readonly (readonly RestaurantPublic[])[]
): RestaurantPublic[] {
  const seen = new Set<string>();
  const merged: RestaurantPublic[] = [];
  for (const pool of pools) {
    for (const restaurant of pool) {
      const key = restaurant.restaurantSlug || restaurant.restaurantId;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(restaurant);
    }
  }
  return merged;
}

function mergeSyncRevisionStrings(...revisions: readonly (string | undefined)[]): string | undefined {
  return revisions.reduce<string | undefined>(
    (acc, revision) => mergeSyncRevisions(acc, revision),
    undefined,
  );
}

async function loadMarketplaceRestaurantsUncached(
  db: Firestore,
  coords: { lat: number; lng: number },
): Promise<{ restaurants: RestaurantPublic[]; poolSyncRevision?: string }> {
  const geoPromise = isMarketplaceGeoIndexEnabled()
    ? loadMarketplaceRestaurantsFromGeoIndex(db, coords)
    : Promise.resolve({ restaurants: [] as RestaurantPublic[], poolSyncRevision: undefined });
  const profilesPromise = loadMarketplaceRestaurantsFromProfiles(db, coords);

  const [geoIndexed, indexed] = await Promise.all([geoPromise, profilesPromise]);
  const scanned =
    indexed.restaurants.length > 0
      ? { restaurants: [] as RestaurantPublic[], poolSyncRevision: undefined }
      : await loadMarketplaceRestaurantsFromTenantsScan(db, coords);

  const merged = mergeRestaurantPools(
    geoIndexed.restaurants,
    indexed.restaurants,
    scanned.restaurants,
  );

  return {
    restaurants: filterPoolByConsumerRadius(sortRestaurants(merged, 'distance')),
    poolSyncRevision: mergeSyncRevisionStrings(
      geoIndexed.poolSyncRevision,
      indexed.poolSyncRevision,
      scanned.poolSyncRevision,
    ),
  };
}

export async function loadMarketplaceRestaurants(
  db: Firestore,
  coords: { lat: number; lng: number },
): Promise<{ restaurants: RestaurantPublic[]; poolSyncRevision?: string }> {
  const cacheKey = toDiscoveryPoolCacheKey(coords.lat, coords.lng);
  const cached = getCachedDiscoveryPool(cacheKey);
  if (cached) {
    return {
      restaurants: [...cached.restaurants],
      poolSyncRevision: cached.poolSyncRevision,
    };
  }

  const inFlight = getInFlightDiscoveryPool(cacheKey);
  if (inFlight) {
    const shared = await inFlight;
    return {
      restaurants: [...shared.restaurants],
      poolSyncRevision: shared.poolSyncRevision,
    };
  }

  const promise = loadMarketplaceRestaurantsUncached(db, coords).then((result) => {
    setCachedDiscoveryPool(cacheKey, result);
    return result;
  });
  setInFlightDiscoveryPool(cacheKey, promise);
  return promise;
}

async function loadMarketplaceRestaurantsFromGeoIndex(
  db: Firestore,
  coords: { lat: number; lng: number },
): Promise<{ restaurants: RestaurantPublic[]; poolSyncRevision?: string }> {
  const { tenantIds } = await resolveNearbyTenantIds(db, coords);
  if (tenantIds.length === 0) {
    return { restaurants: [], poolSyncRevision: undefined };
  }

  const tenantRefs = tenantIds.map((tenantId) => db.collection('tenants').doc(tenantId));
  const tenantDocs = await db.getAll(...tenantRefs);
  const couponsByTenant = await loadActivePublicCouponsByTenantIds(db, tenantIds);
  const restaurants: RestaurantPublic[] = [];
  let poolSyncRevision: string | undefined;

  for (const tenantDoc of tenantDocs) {
    if (!tenantDoc.exists) continue;
    const raw = tenantDoc.data() as Record<string, unknown>;
    if (!isConsumerListedTenant(raw, tenantDoc.id)) continue;
    poolSyncRevision = mergeSyncRevisions(poolSyncRevision, extractTenantSyncRevision(raw));
    const tenant = parseFirestoreTenant(tenantDoc.id, raw);
    restaurants.push(
      projectRestaurantPublic(
        tenant,
        raw,
        coords,
        undefined,
        couponsByTenant.get(tenantDoc.id) ?? [],
      ),
    );
  }

  return {
    restaurants: sortRestaurants(restaurants, 'distance'),
    poolSyncRevision,
  };
}

async function loadMarketplaceRestaurantsFromProfiles(
  db: Firestore,
  coords: { lat: number; lng: number },
): Promise<{ restaurants: RestaurantPublic[]; poolSyncRevision?: string }> {
  const profiles = await loadVisibleDiscoveryProfiles(db);
  if (profiles.length === 0) {
    return { restaurants: [], poolSyncRevision: undefined };
  }

  const tenantRefs = profiles.map((entry) => db.collection('tenants').doc(entry.tenantId));
  const tenantDocs = await db.getAll(...tenantRefs);
  const visibleTenants = tenantDocs.filter(
    (doc) => doc.exists && isConsumerListedTenant(doc.data() as Record<string, unknown>, doc.id),
  );
  const tenantIds = visibleTenants.map((doc) => doc.id);
  const [couponsByTenant, menuTypesEntries] = await Promise.all([
    loadActivePublicCouponsByTenantIds(db, tenantIds),
    Promise.all(
      visibleTenants.map(async (doc) => {
        const tenant = parseFirestoreTenant(doc.id, doc.data() as Record<string, unknown>);
        const types = await loadMenuDietaryTypes(db, doc.id, tenant.slug).catch(() => []);
        return [doc.id, types] as const;
      }),
    ),
  ]);
  const menuTypesByTenant = new Map<string, readonly DishDietaryRawClassification[]>(menuTypesEntries);
  const restaurants: RestaurantPublic[] = [];
  let poolSyncRevision: string | undefined;

  for (const tenantDoc of visibleTenants) {
    const raw = tenantDoc.data() as Record<string, unknown>;
    poolSyncRevision = mergeSyncRevisions(
      poolSyncRevision,
      extractTenantSyncRevision(raw),
      profiles.find((p) => p.tenantId === tenantDoc.id)?.profile.syncRevision,
    );
    const tenant = parseFirestoreTenant(tenantDoc.id, raw);
    restaurants.push(
      projectRestaurantPublic(
        tenant,
        raw,
        coords,
        menuTypesByTenant.get(tenantDoc.id),
        couponsByTenant.get(tenantDoc.id) ?? [],
      ),
    );
  }

  return { restaurants, poolSyncRevision };
}

async function loadMarketplaceRestaurantsFromTenantsScan(
  db: Firestore,
  coords: { lat: number; lng: number },
): Promise<{ restaurants: RestaurantPublic[]; poolSyncRevision?: string }> {
  const [publishedSnap, liveSnap] = await Promise.all([
    db.collection('tenants').where('storeStatus', '==', 'published').get(),
    db.collection('tenants').where('storeStatus', '==', 'live').get(),
  ]);

  const seen = new Set<string>();
  const visibleDocs: QueryDocumentSnapshot[] = [];
  const restaurants: RestaurantPublic[] = [];
  let poolSyncRevision: string | undefined;

  const ingest = (doc: QueryDocumentSnapshot) => {
    if (seen.has(doc.id)) return;
    seen.add(doc.id);
    const raw = doc.data() as Record<string, unknown>;
    if (!isConsumerListedTenant(raw, doc.id)) return;
    visibleDocs.push(doc);
  };

  for (const doc of publishedSnap.docs) ingest(doc);
  for (const doc of liveSnap.docs) ingest(doc);

  const tenantIds = visibleDocs.map((doc) => doc.id);
  const [couponsByTenant, menuTypesEntries] = await Promise.all([
    loadActivePublicCouponsByTenantIds(db, tenantIds),
    Promise.all(
      visibleDocs.map(async (doc) => {
        const tenant = parseFirestoreTenant(doc.id, doc.data() as Record<string, unknown>);
        const types = await loadMenuDietaryTypes(db, doc.id, tenant.slug).catch(() => []);
        return [doc.id, types] as const;
      }),
    ),
  ]);
  const menuTypesByTenant = new Map<string, readonly DishDietaryRawClassification[]>(menuTypesEntries);

  for (const doc of visibleDocs) {
    const raw = doc.data() as Record<string, unknown>;
    poolSyncRevision = mergeSyncRevisions(poolSyncRevision, extractTenantSyncRevision(raw));
    const tenant = parseFirestoreTenant(doc.id, raw);
    restaurants.push(
      projectRestaurantPublic(
        tenant,
        raw,
        coords,
        menuTypesByTenant.get(doc.id),
        couponsByTenant.get(doc.id) ?? [],
      ),
    );
  }

  return { restaurants, poolSyncRevision };
}

export function applyDiscoveryFilters(
  restaurants: readonly RestaurantPublic[],
  filters: DiscoveryFilters = {},
): RestaurantPublic[] {
  let result = [...restaurants];

  if (filters.maxDistanceKm != null) {
    result = result.filter((r) => (r.distanceKm ?? Infinity) <= filters.maxDistanceKm!);
  }
  if (filters.minRating != null) {
    result = result.filter((r) => (r.rating ?? 0) >= filters.minRating!);
  }
  if (filters.maxDeliveryFee != null) {
    result = result.filter((r) => (r.deliveryFee ?? 0) <= filters.maxDeliveryFee!);
  }
  if (filters.vegOnly === true || filters.dietaryPreference === 'pure_veg') {
    result = result.filter((r) =>
      r.dietaryClassification != null
        ? r.dietaryClassification === 'pure_veg'
        : r.badges.includes('pure_veg'),
    );
  } else if (filters.dietaryPreference === 'non_veg') {
    result = result.filter((r) =>
      r.dietaryClassification != null
        ? r.dietaryClassification === 'non_veg'
        : r.badges.includes('non_veg'),
    );
  }
  if (filters.cloudKitchenOnly) {
    result = result.filter((r) => r.badges.includes('cloud_kitchen') || r.kitchenFormat === 'cloud_kitchen');
  }
  if (filters.kitchenFormat) {
    result = result.filter((r) => r.kitchenFormat === filters.kitchenFormat);
  }
  if (filters.offersOnly) {
    result = result.filter((r) => r.badges.includes('offer'));
  }
  if (filters.openNowOnly) {
    result = result.filter((r) => r.isOpen);
  }
  if (filters.cuisines?.length) {
    const wanted = new Set(filters.cuisines.map((c) => c.toLowerCase()));
    result = result.filter((r) => r.cuisines.some((c) => wanted.has(c.toLowerCase())));
  }

  return sortRestaurants(result, filters.sort);
}

function sortRestaurants(
  restaurants: readonly RestaurantPublic[],
  sort: DiscoveryFilters['sort'] = 'popularity',
): RestaurantPublic[] {
  const copy = [...restaurants];
  switch (sort) {
    case 'distance':
      return copy.sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity));
    case 'rating':
      return copy.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    case 'eta':
      return copy.sort((a, b) => (a.etaMinutes?.min ?? 999) - (b.etaMinutes?.min ?? 999));
    case 'newest':
      return copy.sort((a, b) => Number(b.badges.includes('new')) - Number(a.badges.includes('new')));
    case 'alphabetical':
      return copy.sort((a, b) => a.displayName.localeCompare(b.displayName));
    case 'popularity':
    default:
      return copy.sort((a, b) => (b.ratingCount ?? 0) - (a.ratingCount ?? 0));
  }
}

function selectForCollection(id: DiscoveryCollectionId, pool: readonly RestaurantPublic[]): RestaurantPublic[] {
  switch (id) {
    case 'nearby':
      return sortRestaurants(pool, 'distance');
    case 'top-rated':
      return sortRestaurants(pool, 'rating');
    case 'fast-delivery':
      return pool.filter((r) => (r.etaMinutes?.max ?? 99) <= 30);
    case 'cloud-kitchens':
      return pool.filter((r) => r.kitchenFormat === 'cloud_kitchen' || r.badges.includes('cloud_kitchen'));
    case 'offers':
      return pool.filter((r) => r.badges.includes('offer'));
    case 'trending':
      return sortRestaurants(pool, 'popularity').slice(0, 8);
    case 'recommended':
      return sortRestaurants(pool, 'rating').filter((r) => r.isOpen);
    case 'popular-near-you':
      return sortRestaurants(pool, 'popularity').filter((r) => (r.distanceKm ?? 99) <= 4);
    case 'new-on-orderbhojan':
    case 'recently-added':
      return pool.filter((r) => r.badges.includes('new'));
    case 'breakfast':
      return pool.filter((r) =>
        r.cuisines.some((c) => /breakfast|beverage|snack|chai/i.test(c)),
      );
    case 'lunch':
      return pool.filter((r) =>
        r.cuisines.some((c) => /meals|thali|biryani|indian/i.test(c)),
      );
    case 'dinner':
      return sortRestaurants(pool, 'rating');
    case 'late-night':
      return pool.filter(
        (r) =>
          r.cuisines.some((c) => /late night|biryani/i.test(c)) ||
          r.badges.includes('cloud_kitchen'),
      );
    case 'festival-specials':
      return pool.filter((r) => r.cuisines.some((c) => /festive|thali/i.test(c)));
    case 'healthy-choices':
      return pool.filter(
        (r) =>
          r.badges.includes('pure_veg') ||
          r.cuisines.some((c) => /healthy|salad/i.test(c)),
      );
    case 'family-meals':
      return pool.filter((r) => r.cuisines.some((c) => /family|meals/i.test(c)));
    case 'beverages':
      return pool.filter((r) => r.cuisines.some((c) => /beverage|snack|chai/i.test(c)));
    case 'desserts':
      return pool.filter((r) => r.cuisines.some((c) => /dessert|bakery/i.test(c)));
    case 'featured':
      return sortRestaurants(pool, 'rating').slice(0, 6);
    default:
      return [];
  }
}

function paginate(
  items: readonly RestaurantPublic[],
  page: number,
  limit: number,
): { items: RestaurantPublic[]; pagination: DiscoveryPagination } {
  const start = (page - 1) * limit;
  const slice = items.slice(start, start + limit);
  return {
    items: slice,
    pagination: {
      page,
      limit,
      hasMore: start + limit < items.length,
      total: items.length,
    },
  };
}

function filtersForCollection(
  collectionId: DiscoveryCollectionId,
  filters: DiscoveryFilters = {},
): DiscoveryFilters {
  if (collectionId === 'cloud-kitchens') {
    const { cloudKitchenOnly: _c, kitchenFormat: _k, ...rest } = filters;
    return rest;
  }
  return filters;
}

function locationLabel(lat: number, lng: number): string {
  if (lat > 18.4 && lat < 18.7 && lng > 73.7 && lng < 74.05) return 'Pune';
  if (lat > 17 && lat < 18 && lng > 78 && lng < 79) return 'Hyderabad';
  if (lat > 12.8 && lat < 13.2 && lng > 77.4 && lng < 77.8) return 'Bengaluru';
  if (lat > 18.9 && lat < 19.3 && lng > 72.7 && lng < 73.1) return 'Mumbai';
  return 'Your area';
}

export function buildDiscoveryCollection(
  id: DiscoveryCollectionId,
  pool: readonly RestaurantPublic[],
  params: DiscoveryRequestParams,
): DiscoveryCollection {
  const page = params.page ?? 1;
  const limit = params.limit ?? 6;
  const meta = COLLECTION_META[id] ?? COLLECTION_META.featured;
  const scopedFilters = filtersForCollection(id, params.filters);
  let filtered = applyDiscoveryFilters([...pool], scopedFilters);
  filtered = selectForCollection(id, filtered);
  const { items, pagination } = paginate(filtered, page, limit);

  return {
    id,
    title: meta.title,
    subtitle: meta.subtitle,
    restaurants: items,
    pagination,
    backedByApi: meta.backedByApi,
  };
}

export function buildDiscoveryHome(
  pool: readonly RestaurantPublic[],
  params: DiscoveryRequestParams,
): DiscoveryHomeResponse {
  const collections = HOME_COLLECTION_IDS.map((id) =>
    buildDiscoveryCollection(id, pool, { ...params, page: 1, limit: 6 }),
  ).filter((c) => c.restaurants.length > 0);

  return {
    locationLabel: locationLabel(params.lat, params.lng),
    collections,
  };
}

function requireDiscoveryCoordinates(url: URL): { lat: number; lng: number } {
  const latParam = url.searchParams.get('lat');
  const lngParam = url.searchParams.get('lng');
  if (latParam == null || lngParam == null || latParam === '' || lngParam === '') {
    throw Object.assign(new Error('lat and lng are required'), {
      statusCode: 400,
      code: 'LOCATION_REQUIRED',
    });
  }
  const lat = Number(latParam);
  const lng = Number(lngParam);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
    throw Object.assign(new Error('lat and lng are required'), {
      statusCode: 400,
      code: 'LOCATION_REQUIRED',
    });
  }
  return { lat, lng };
}

export function parseDiscoveryRequest(url: URL): DiscoveryRequestParams {
  const { lat, lng } = requireDiscoveryCoordinates(url);
  const page = Number(url.searchParams.get('page') ?? '1');
  const limit = Number(url.searchParams.get('limit') ?? '6');
  const maxDistanceKm = url.searchParams.get('maxDistanceKm');
  const minRating = url.searchParams.get('minRating');
  const maxDeliveryFee = url.searchParams.get('maxDeliveryFee');
  const sort = url.searchParams.get('sort');
  const kitchenFormat = url.searchParams.get('kitchenFormat');
  const cuisines = url.searchParams.get('cuisines');
  const filters: DiscoveryFilters = {
    ...(maxDistanceKm ? { maxDistanceKm: Number(maxDistanceKm) } : {}),
    ...(minRating ? { minRating: Number(minRating) } : {}),
    ...(maxDeliveryFee ? { maxDeliveryFee: Number(maxDeliveryFee) } : {}),
    ...(url.searchParams.get('dietaryPreference') ? { dietaryPreference: url.searchParams.get('dietaryPreference') as 'pure_veg' | 'non_veg' | 'both' } : {}),
    ...(url.searchParams.get('vegOnly') === 'true' ? { vegOnly: true } : {}),
    ...(url.searchParams.get('cloudKitchenOnly') === 'true' ? { cloudKitchenOnly: true } : {}),
    ...(kitchenFormat ? { kitchenFormat: kitchenFormat as KitchenFormat } : {}),
    ...(url.searchParams.get('offersOnly') === 'true' ? { offersOnly: true } : {}),
    ...(url.searchParams.get('openNowOnly') === 'true' ? { openNowOnly: true } : {}),
    ...(cuisines ? { cuisines: cuisines.split(',').map((c) => c.trim()).filter(Boolean) } : {}),
    ...(sort ? { sort: sort as DiscoveryFilters['sort'] } : {}),
  };

  return { lat, lng, page, limit, filters };
}
