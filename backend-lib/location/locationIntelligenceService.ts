/**
 * Unified Location Intelligence Service with Google Maps primary provider
 * and Nominatim / Haversine explicit fallback.
 */

import { computeDistanceKm } from '../../packages/location-core/src/serviceability.js';
import type { AddressText, DeliveryAddressMeta } from '../../packages/location-core/src/types.js';
import { getCachedReverseGeocode, setCachedReverseGeocode, toRoundedCacheKey } from './cache.js';
import { forwardGeocodeWithNominatim, type ForwardGeocodeResult } from './forwardGeocode.js';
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
import { reverseGeocode as reverseGeocodeNominatim, type ReverseGeocodeResult } from './reverseGeocode.js';
import { recordLocationUsage } from './usageTracker.js';

export interface UnifiedAutocompleteResult {
  readonly provider: 'google_maps' | 'unavailable';
  readonly manualEntryRequired?: boolean;
  readonly sessionToken?: string;
  readonly predictions: readonly PlacesAutocompletePrediction[];
}

export interface UnifiedReverseResult extends ReverseGeocodeResult {
  readonly provider: 'google_maps' | 'nominatim';
  readonly normalized: NormalizedLocationDto;
}

export interface UnifiedRouteResponse {
  readonly provider: 'google_routes' | 'haversine_fallback';
  readonly calculationMethod: 'google_routes' | 'haversine_estimate';
  readonly authoritativeRoad: boolean;
  readonly roadDistanceKm: number | null;
  readonly straightLineDistanceKm: number;
  readonly durationMinutes: number | null;
  readonly encodedPolyline: string | null;
  readonly trafficAware: boolean;
  readonly cached: boolean;
  readonly fallbackReason?: string;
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

  // Nominatim Usage Policy prohibits live autocomplete; return empty predictions so UI
  // prompts manual address entry cleanly.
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
    throw Object.assign(new Error('Google Places API is not enabled on server'), { statusCode: 503 });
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
  const sanitizedQuery = params.query.replace(/\b\+?\d[\d\s-]{8,}\b/g, '').replace(/\S+@\S+\.\S+/g, '').trim();
  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (flags.GOOGLE_PLACES_ENABLED && apiKey) {
    try {
      const results = await forwardGeocodeWithGoogle(
        { query: sanitizedQuery || params.query, country: params.countryCodes || 'IN', apiKey },
        fetchPort,
      );
      if (results.length > 0) {
        return results.slice(0, params.limit ?? 5).map((r) => ({
          lat: r.coordinates.lat,
          lng: r.coordinates.lng,
          displayName: r.formattedAddress,
        }));
      }
    } catch {
      recordLocationUsage('geocoding_forward', 'fallback');
    }
  }

  return forwardGeocodeWithNominatim({ ...params, query: sanitizedQuery || params.query }, fetchPort);
}

export async function reverseGeocodeUnified(
  params: { lat: number; lng: number; language?: string },
  fetchPort?: GoogleFetchPort,
): Promise<UnifiedReverseResult> {
  if (!isValidLatLng(params.lat, params.lng)) {
    throw Object.assign(new Error('Valid lat and lng are required'), { statusCode: 400 });
  }

  const cacheKey = toRoundedCacheKey(params.lat, params.lng);
  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (flags.GOOGLE_PLACES_ENABLED && apiKey) {
    try {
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
    } catch {
      recordLocationUsage('geocoding_reverse', 'fallback');
    }
  }

  const cached = getCachedReverseGeocode<UnifiedReverseResult>(cacheKey);
  if (cached) {
    recordLocationUsage('geocoding_reverse', 'hit');
    return cached;
  }

  const nom = await reverseGeocodeNominatim(params, fetchPort);
  const normalized: NormalizedLocationDto = {
    placeId: nom.meta.placeId ? String(nom.meta.placeId) : null,
    formattedAddress: nom.text.formatted,
    coordinates: { lat: params.lat, lng: params.lng },
    addressComponents: {
      flat: nom.text.flat ?? '',
      building: nom.text.building ?? '',
      street: nom.text.road ?? '',
      area: nom.text.area ?? nom.text.suburb ?? '',
      landmark: nom.text.landmark ?? '',
      city: nom.text.city ?? '',
      district: nom.text.district ?? '',
      state: nom.text.state ?? '',
      pincode: nom.text.pincode ?? '',
      country: nom.text.country ?? 'India',
    },
    source: 'nominatim',
    accuracyMeters: null,
    verified: false,
    updatedAt: new Date().toISOString(),
  };

  return { ...nom, provider: 'nominatim', normalized };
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
  if (!isValidLatLng(params.origin.lat, params.origin.lng) || !isValidLatLng(params.destination.lat, params.destination.lng)) {
    throw Object.assign(new Error('Valid origin and destination coordinates are required'), { statusCode: 400 });
  }

  const straightLineDistanceKm = computeDistanceKm(
    params.origin.lat,
    params.origin.lng,
    params.destination.lat,
    params.destination.lng,
  );

  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (flags.GOOGLE_ROUTES_ENABLED && apiKey) {
    try {
      const route = await computeGoogleRoute({ ...params, apiKey }, fetchPort);
      return {
        ...route,
        authoritativeRoad: true,
        straightLineDistanceKm,
      };
    } catch (error) {
      recordLocationUsage('routes_compute', 'fallback');
      return {
        provider: 'haversine_fallback',
        calculationMethod: 'haversine_estimate',
        authoritativeRoad: false,
        roadDistanceKm: null,
        straightLineDistanceKm,
        durationMinutes: null,
        encodedPolyline: null,
        trafficAware: false,
        cached: false,
        fallbackReason: error instanceof Error ? error.message : 'Google Routes unavailable',
      };
    }
  }

  return {
    provider: 'haversine_fallback',
    calculationMethod: 'haversine_estimate',
    authoritativeRoad: false,
    roadDistanceKm: null,
    straightLineDistanceKm,
    durationMinutes: null,
    encodedPolyline: null,
    trafficAware: false,
    cached: false,
    fallbackReason: 'GOOGLE_ROUTES_ENABLED is false or server key not configured',
  };
}

export async function computeRouteMatrixUnified(
  params: {
    origin: { lat: number; lng: number };
    destinations: ReadonlyArray<{ id?: string; lat: number; lng: number }>;
    travelMode?: 'TWO_WHEELER' | 'DRIVE';
  },
  fetchPort?: GoogleFetchPort,
) {
  const shortlist = params.destinations.slice(0, 10);
  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (flags.GOOGLE_ROUTES_ENABLED && apiKey) {
    try {
      const rows = await computeGoogleRouteMatrix(
        { origin: params.origin, destinations: shortlist, travelMode: params.travelMode, apiKey },
        fetchPort,
      );
      return rows.map((r) => ({
        id: shortlist[r.destinationIndex]?.id ?? String(r.destinationIndex),
        destinationIndex: r.destinationIndex,
        provider: 'google_routes' as const,
        calculationMethod: 'google_routes' as const,
        authoritativeRoad: r.status === 'OK',
        roadDistanceKm: r.roadDistanceKm,
        durationMinutes: r.durationMinutes,
        straightLineDistanceKm: computeDistanceKm(
          params.origin.lat,
          params.origin.lng,
          shortlist[r.destinationIndex]!.lat,
          shortlist[r.destinationIndex]!.lng,
        ),
      }));
    } catch {
      recordLocationUsage('routes_matrix', 'fallback');
    }
  }

  return shortlist.map((dest, idx) => ({
    id: dest.id ?? String(idx),
    destinationIndex: idx,
    provider: 'haversine_fallback' as const,
    calculationMethod: 'haversine_estimate' as const,
    authoritativeRoad: false,
    roadDistanceKm: null,
    durationMinutes: null,
    straightLineDistanceKm: computeDistanceKm(params.origin.lat, params.origin.lng, dest.lat, dest.lng),
  }));
}
