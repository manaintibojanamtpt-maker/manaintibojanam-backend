/**
 * In-memory Google Maps SKU / category usage and cache telemetry tracker.
 * Stores aggregate counters only — never logs customer addresses or secrets.
 */

export type LocationUsageCategory =
  | 'places_autocomplete'
  | 'place_details'
  | 'geocoding_forward'
  | 'geocoding_reverse'
  | 'routes_compute'
  | 'routes_matrix';

export interface LocationUsageReport {
  readonly counts: Record<LocationUsageCategory, number>;
  readonly totalRequests: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly cacheHitRate: number;
  readonly fallbackCount: number;
  readonly errorCount: number;
  readonly lastUpdatedAt: string | null;
}

const counts: Record<LocationUsageCategory, number> = {
  places_autocomplete: 0,
  place_details: 0,
  geocoding_forward: 0,
  geocoding_reverse: 0,
  routes_compute: 0,
  routes_matrix: 0,
};

let cacheHits = 0;
let cacheMisses = 0;
let fallbackCount = 0;
let errorCount = 0;
let lastUpdatedAt: string | null = null;

export function recordLocationUsage(
  category: LocationUsageCategory,
  outcome: 'hit' | 'miss' | 'fallback' | 'error',
): void {
  counts[category] += 1;
  if (outcome === 'hit') cacheHits += 1;
  else if (outcome === 'miss') cacheMisses += 1;
  else if (outcome === 'fallback') fallbackCount += 1;
  else if (outcome === 'error') errorCount += 1;
  lastUpdatedAt = new Date().toISOString();
}

export function getLocationUsageReport(): LocationUsageReport {
  const totalRequests = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const cacheLookups = cacheHits + cacheMisses;
  const cacheHitRate = cacheLookups > 0 ? Number((cacheHits / cacheLookups).toFixed(4)) : 0;

  return {
    counts: { ...counts },
    totalRequests,
    cacheHits,
    cacheMisses,
    cacheHitRate,
    fallbackCount,
    errorCount,
    lastUpdatedAt,
  };
}

export function resetLocationUsageReport(): void {
  for (const key of Object.keys(counts) as LocationUsageCategory[]) {
    counts[key] = 0;
  }
  cacheHits = 0;
  cacheMisses = 0;
  fallbackCount = 0;
  errorCount = 0;
  lastUpdatedAt = null;
}
