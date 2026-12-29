import { encodeGeohashPoint } from '../shared/serverBundleHelpers.js';

export class TenantLocationValidationError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'TenantLocationValidationError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function coordinateNumber(value: unknown): number | undefined {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function isValidTenantCoordinatePair(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

/**
 * Merge an owner location patch without retaining a geohash from an older
 * coordinate pair. Geohash is always derived server-side from the final
 * latitude/longitude, never accepted as authoritative client input.
 */
export function mergeTenantLocation(
  existingValue: unknown,
  incomingValue: unknown,
): Record<string, unknown> {
  if (!isRecord(incomingValue)) {
    throw new TenantLocationValidationError('Kitchen location must be an object.');
  }

  const existing = isRecord(existingValue) ? existingValue : {};
  const merged: Record<string, unknown> = { ...existing, ...incomingValue };
  const coordinateWasPatched =
    Object.prototype.hasOwnProperty.call(incomingValue, 'lat') ||
    Object.prototype.hasOwnProperty.call(incomingValue, 'lng');

  const lat = coordinateNumber(merged.lat);
  const lng = coordinateNumber(merged.lng);

  if (lat === undefined || lng === undefined || !isValidTenantCoordinatePair(lat, lng)) {
    if (coordinateWasPatched) {
      throw new TenantLocationValidationError(
        'Enter valid kitchen latitude and longitude before saving. Coordinates must be within valid ranges and cannot both be zero.',
      );
    }

    // An address-only edit on a legacy record must not preserve an unusable,
    // potentially stale geohash that could create a false geo-index entry.
    delete merged.geohash;
    return merged;
  }

  const geohash = encodeGeohashPoint({ lat, lng }, 7);
  if (!geohash.ok) {
    throw new TenantLocationValidationError('Could not calculate the kitchen location index.');
  }

  return {
    ...merged,
    lat,
    lng,
    geohash: geohash.value,
  };
}
