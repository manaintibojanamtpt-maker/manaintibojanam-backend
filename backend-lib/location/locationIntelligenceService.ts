/**
 * Unified Location Intelligence Service — Google-only authoritative workflows
 * (Places, Geocoding, Routes). No Nominatim fallback or Haversine routing fallback;
 * failures return explicit retryable 503 errors so callers preserve manual entry.
 */

import type { AddressText, DeliveryAddressMeta } from '../../packages/location-core/src/types.js';
import { toRoundedCacheKey } from './cache.js';
import type { ForwardGeocodeResult } from './forwardGeocode.js';
import {
  getGoogleMapsFeatureFlags,
  getGoogleMapsServerApiKey,
  isValidLatLng,
} from './googleMapsConfig.js';
import {
  autocompleteWithGooglePlaces,
  computeGoogleRoute,
  computeGoogleRouteMatrix,
  forwardGeocodeWithGoogle,
  getPlaceDetailsWithGoogle,
  reverseGeocodeWithGoogle,
  type GoogleFetchPort,
  type PlacesAutocompletePrediction,
} from './googleMapsProvider.js';
import type { NormalizedLocationDto } from './normalizedLocation.js';
import type { ReverseGeocodeResult } from './reverseGeocode.js';
import { recordLocationUsage } from './usageTracker.js';

export interface UnifiedAutocompleteResult {
  readonly provider: 'google_maps' | 'unavailable';
  readonly manualEntryRequired?: boolean;
  readonly sessionToken?: string;
  readonly predictions: readonly PlacesAutocompletePrediction[];
}

export interface UnifiedReverseResult extends ReverseGeocodeResult {
  readonly provider: 'google_maps';
  readonly normalized: NormalizedLocationDto;
}

export interface UnifiedRouteResponse {
  readonly provider: 'google_routes';
  readonly calculationMethod: 'google_routes';
  readonly authoritativeRoad: true;
  readonly roadDistanceKm: number;
  readonly durationMinutes: number;
  readonly encodedPolyline: string | null;
  readonly trafficAware: boolean;
  readonly cached: boolean;
}

function normalizedToAddressText(norm: NormalizedLocationDto): AddressText {
  const c = norm.addressComponents;
  const shortParts = [c.area || c.street || c.building, c.city].filter(Boolean);
  return {
    flat: c.flat || undefined,
    building: c.building || undefined,
    landmark: c.landmark || undefined,
    road: c.street || undefined,
    area: c.area || undefined,
    city: c.city || undefined,
    district: c.district || undefined,
    state: c.state || undefined,
    pincode: c.pincode || undefined,
    country: c.country || 'India',
    formatted: norm.formattedAddress,
    shortLabel: shortParts.join(', ') || norm.formattedAddress,
  };
}

export async function autocompleteAddressUnified(
  params: {
    input: string;
    sessionToken?: string;
    lat?: number;
    lng?: number;
    radiusMeters?: number;
    country?: string;
  },
  fetchPort?: GoogleFetchPort,
): Promise<UnifiedAutocompleteResult> {
  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (flags.GOOGLE_PLACES_ENABLED && apiKey) {
    try {
      const predictions = await autocompleteWithGooglePlaces(
        {
          input: params.input,
          sessionToken: params.sessionToken,
          lat: params.lat,
          lng: params.lng,
          radiusMeters: params.radiusMeters,
          country: params.country,
          apiKey,
        },
        fetchPort,
      );
      return {
        provider: 'google_maps',
        manualEntryRequired: false,
        sessionToken: params.sessionToken,
        predictions,
      };
    } catch {
      recordLocationUsage('places_autocomplete', 'fallback');
    }
  }

  return {
    provider: 'unavailable',
    manualEntryRequired: true,
    predictions: [],
  };
}

export async function getPlaceDetailsUnified(
  params: { placeId: string; sessionToken?: string },
  fetchPort?: GoogleFetchPort,
): Promise<NormalizedLocationDto> {
  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (!flags.GOOGLE_PLACES_ENABLED || !apiKey) {
    throw Object.assign(new Error('Google Places API is not enabled on server'), {
      statusCode: 503,
      retryable: true,
    });
  }

  return getPlaceDetailsWithGoogle(
    { placeId: params.placeId, sessionToken: params.sessionToken, apiKey },
    fetchPort,
  );
}

export async function searchAddressUnified(
  params: { query: string; limit?: number; countryCodes?: string },
  fetchPort?: GoogleFetchPort,
): Promise<ForwardGeocodeResult[]> {
  const sanitizedQuery = params.query
    .replace(/\b\+?\d[\d\s-]{8,}\b/g, '')
    .replace(/\S+@\S+\.\S+/g, '')
    .trim();
  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (!flags.GOOGLE_PLACES_ENABLED || !apiKey) {
    throw Object.assign(new Error('Google Geocoding is unavailable; enter address manually'), {
      statusCode: 503,
      retryable: true,
    });
  }

  const results = await forwardGeocodeWithGoogle(
    { query: sanitizedQuery || params.query, country: params.countryCodes || 'IN', apiKey },
    fetchPort,
  );
  return results.slice(0, params.limit ?? 5).map((r) => ({
    lat: r.coordinates.lat,
    lng: r.coordinates.lng,
    displayName: r.formattedAddress,
  }));
}

export async function reverseGeocodeUnified(
  params: { lat: number; lng: number; language?: string },
  fetchPort?: GoogleFetchPort,
): Promise<UnifiedReverseResult> {
  if (!isValidLatLng(params.lat, params.lng)) {
    throw Object.assign(new Error('Valid lat and lng are required'), { statusCode: 400 });
  }

  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (!flags.GOOGLE_PLACES_ENABLED || !apiKey) {
    throw Object.assign(new Error('Google Reverse Geocoding is unavailable; enter address manually'), {
      statusCode: 503,
      retryable: true,
    });
  }

  const cacheKey = toRoundedCacheKey(params.lat, params.lng);
  const norm = await reverseGeocodeWithGoogle({ ...params, apiKey }, fetchPort);
  const text = normalizedToAddressText(norm);
  const meta: DeliveryAddressMeta = {
    provider: 'google_maps',
    precision: 'exact',
    cacheKey,
    placeId: norm.placeId ?? undefined,
    capturedAt: Date.now(),
  };
  return {
    provider: 'google_maps',
    text,
    meta,
    displayLabel: text.shortLabel,
    cacheKey,
    normalized: norm,
  };
}

export async function computeRouteUnified(
  params: {
    origin: { lat: number; lng: number };
    destination: { lat: number; lng: number };
    travelMode?: 'TWO_WHEELER' | 'DRIVE';
    trafficAware?: boolean;
    tenantId?: string;
  },
  fetchPort?: GoogleFetchPort,
): Promise<UnifiedRouteResponse> {
  if (
    !isValidLatLng(params.origin.lat, params.origin.lng) ||
    !isValidLatLng(params.destination.lat, params.destination.lng)
  ) {
    throw Object.assign(new Error('Valid origin and destination coordinates are required'), {
      statusCode: 400,
    });
  }

  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (!flags.GOOGLE_ROUTES_ENABLED || !apiKey) {
    throw Object.assign(new Error('Delivery route service is unavailable. Please retry.'), {
      statusCode: 503,
      retryable: true,
    });
  }

  const route = await computeGoogleRoute(
    { ...params, trafficAware: params.trafficAware === true, apiKey },
    fetchPort,
  );
  return {
    ...route,
    authoritativeRoad: true,
  };
}

export async function computeRouteMatrixUnified(
  params: {
    origin: { lat: number; lng: number };
    destinations: ReadonlyArray<{ id?: string; lat: number; lng: number }>;
    travelMode?: 'TWO_WHEELER' | 'DRIVE';
    trafficAware?: boolean;
  },
  fetchPort?: GoogleFetchPort,
) {
  const shortlist = params.destinations.slice(0, 10);
  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (!flags.GOOGLE_ROUTES_ENABLED || !apiKey) {
    throw Object.assign(new Error('Route Matrix service is unavailable. Please retry.'), {
      statusCode: 503,
      retryable: true,
    });
  }

  const rows = await computeGoogleRouteMatrix(
    {
      origin: params.origin,
      destinations: shortlist,
      travelMode: params.travelMode,
      trafficAware: params.trafficAware === true,
      apiKey,
    },
    fetchPort,
  );

  return rows.map((r) => ({
    id: shortlist[r.destinationIndex]?.id ?? String(r.destinationIndex),
    destinationIndex: r.destinationIndex,
    serviceable: r.status === 'OK',
    provider: 'google_routes' as const,
    calculationMethod: 'google_routes' as const,
    authoritativeRoad: r.status === 'OK',
    roadDistanceKm: r.roadDistanceKm,
    durationMinutes: r.durationMinutes,
  }));
}
