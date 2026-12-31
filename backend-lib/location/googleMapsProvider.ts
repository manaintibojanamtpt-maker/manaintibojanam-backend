/**
 * Google Maps Platform server-side provider:
 * - Places API (New): Autocomplete & Place Details with minimal field masks
 * - Geocoding API: Forward & Reverse geocoding
 * - Routes API v2: computeRoutes & computeRouteMatrix
 */

import { isValidLatLng } from './googleMapsConfig.js';
import {
  parseGoogleAddressComponents,
  type GoogleAddressComponentRaw,
  type NormalizedLocationDto,
} from './normalizedLocation.js';
import { recordLocationUsage } from './usageTracker.js';

export type GoogleFetchPort = (url: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: GoogleFetchPort = (url, init) => fetch(url, init);

const MAX_MATRIX_DESTINATIONS = 10;

// In-flight request deduplication only (no persistent caching of Place Details or Routes API responses
// per Google Maps Platform Terms). Place IDs may be retained by callers.
const inFlightPlaceDetails = new Map<string, Promise<NormalizedLocationDto>>();
const inFlightRoutes = new Map<string, Promise<GoogleRouteResult>>();

export interface PlacesAutocompletePrediction {
  readonly placeId: string;
  readonly primaryText: string;
  readonly secondaryText: string;
  readonly fullText: string;
  readonly types: readonly string[];
}

export interface PlacesAutocompleteInput {
  readonly input: string;
  readonly sessionToken?: string;
  readonly lat?: number;
  readonly lng?: number;
  readonly radiusMeters?: number;
  readonly country?: string;
  readonly apiKey: string;
}

export interface GoogleRouteResult {
  readonly provider: 'google_routes';
  readonly calculationMethod: 'google_routes';
  readonly roadDistanceKm: number;
  readonly durationMinutes: number;
  readonly encodedPolyline: string | null;
  readonly trafficAware: boolean;
  readonly cached: boolean;
}

export interface GoogleRouteMatrixEntry {
  readonly destinationIndex: number;
  readonly serviceable: boolean;
  readonly roadDistanceKm: number | null;
  readonly durationMinutes: number | null;
  readonly status: 'OK' | 'NOT_FOUND';
}

function parseDurationSeconds(durationStr: string | undefined): number {
  if (!durationStr) return 0;
  const match = String(durationStr).match(/^(\d+(?:\.\d+)?)s$/);
  return match ? Math.max(1, Math.round(Number(match[1]) / 60)) : 0;
}

export async function autocompleteWithGooglePlaces(
  params: PlacesAutocompleteInput,
  fetchPort: GoogleFetchPort = defaultFetch,
): Promise<PlacesAutocompletePrediction[]> {
  const input = params.input.trim();
  if (input.length < 2) return [];

  const body: Record<string, unknown> = {
    input,
    includedRegionCodes: [params.country || 'IN'],
    languageCode: 'en',
  };
  if (params.sessionToken) {
    body.sessionToken = params.sessionToken;
  }
  if (params.lat !== undefined && params.lng !== undefined && isValidLatLng(params.lat, params.lng)) {
    body.locationBias = {
      circle: {
        center: { latitude: params.lat, longitude: params.lng },
        radius: Math.min(Math.max(params.radiusMeters ?? 25000, 500), 50000),
      },
    };
  }

  const res = await fetchPort('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': params.apiKey,
      'X-Goog-FieldMask':
        'suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.types',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    recordLocationUsage('places_autocomplete', 'error');
    throw Object.assign(new Error(`Google Places Autocomplete failed: ${res.status}`), {
      statusCode: res.status >= 500 ? 502 : res.status,
    });
  }

  recordLocationUsage('places_autocomplete', 'miss');
  const json = (await res.json()) as {
    suggestions?: Array<{
      placePrediction?: {
        placeId?: string;
        text?: { text?: string };
        structuredFormat?: {
          mainText?: { text?: string };
          secondaryText?: { text?: string };
        };
        types?: string[];
      };
    }>;
  };

  return (json.suggestions ?? [])
    .map((s) => s.placePrediction)
    .filter((p): p is NonNullable<typeof p> => Boolean(p?.placeId))
    .map((p) => {
      const fullText = p.text?.text ?? '';
      const primaryText = p.structuredFormat?.mainText?.text ?? fullText;
      const secondaryText = p.structuredFormat?.secondaryText?.text ?? '';
      return {
        placeId: p.placeId!,
        primaryText,
        secondaryText,
        fullText: fullText || [primaryText, secondaryText].filter(Boolean).join(', '),
        types: Array.isArray(p.types) ? p.types : [],
      };
    });
}

export async function getPlaceDetailsWithGoogle(
  params: { placeId: string; sessionToken?: string; apiKey: string },
  fetchPort: GoogleFetchPort = defaultFetch,
): Promise<NormalizedLocationDto> {
  const placeId = params.placeId.trim();
  if (!placeId) {
    throw Object.assign(new Error('placeId is required'), { statusCode: 400 });
  }

  const inflight = inFlightPlaceDetails.get(placeId);
  if (inflight) {
    recordLocationUsage('place_details', 'hit');
    return inflight;
  }

  const promise = (async (): Promise<NormalizedLocationDto> => {
    const qs = params.sessionToken
      ? `?sessionToken=${encodeURIComponent(params.sessionToken)}`
      : '';
    const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}${qs}`;

    const res = await fetchPort(url, {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': params.apiKey,
        'X-Goog-FieldMask': 'id,displayName,formattedAddress,location,addressComponents',
      },
    });

    if (!res.ok) {
      recordLocationUsage('place_details', 'error');
      throw Object.assign(new Error(`Google Place Details failed: ${res.status}`), {
        statusCode: res.status >= 500 ? 502 : res.status,
      });
    }

    recordLocationUsage('place_details', 'miss');
    const data = (await res.json()) as {
      id?: string;
      formattedAddress?: string;
      location?: { latitude?: number; longitude?: number };
      addressComponents?: GoogleAddressComponentRaw[];
    };

    const lat = Number(data.location?.latitude);
    const lng = Number(data.location?.longitude);
    if (!isValidLatLng(lat, lng)) {
      throw Object.assign(new Error('Google Place Details returned invalid coordinates'), { statusCode: 502 });
    }

    return {
      placeId: data.id ?? placeId,
      formattedAddress: String(data.formattedAddress ?? ''),
      coordinates: { lat, lng },
      addressComponents: parseGoogleAddressComponents(data.addressComponents),
      source: 'google_maps',
      accuracyMeters: null,
      verified: false,
      updatedAt: new Date().toISOString(),
    };
  })();

  inFlightPlaceDetails.set(placeId, promise);
  try {
    return await promise;
  } finally {
    inFlightPlaceDetails.delete(placeId);
  }
}

export async function forwardGeocodeWithGoogle(
  params: { query: string; country?: string; apiKey: string },
  fetchPort: GoogleFetchPort = defaultFetch,
): Promise<NormalizedLocationDto[]> {
  const qs = new URLSearchParams({
    address: params.query.trim(),
    components: `country:${(params.country || 'IN').toUpperCase()}`,
    key: params.apiKey,
  });

  const res = await fetchPort(`https://maps.googleapis.com/maps/api/geocode/json?${qs.toString()}`);
  if (!res.ok) {
    recordLocationUsage('geocoding_forward', 'error');
    throw Object.assign(new Error(`Google Geocoding failed: ${res.status}`), { statusCode: 502 });
  }

  const data = (await res.json()) as {
    status?: string;
    results?: Array<{
      place_id?: string;
      formatted_address?: string;
      geometry?: { location?: { lat?: number; lng?: number } };
      address_components?: GoogleAddressComponentRaw[];
    }>;
  };

  if (data.status && data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
    recordLocationUsage('geocoding_forward', 'error');
    throw Object.assign(new Error(`Google Geocoding status: ${data.status}`), { statusCode: 502 });
  }

  recordLocationUsage('geocoding_forward', 'miss');
  return (data.results ?? [])
    .filter((r) => isValidLatLng(Number(r.geometry?.location?.lat), Number(r.geometry?.location?.lng)))
    .map((r) => ({
      placeId: r.place_id ?? null,
      formattedAddress: String(r.formatted_address ?? ''),
      coordinates: {
        lat: Number(r.geometry!.location!.lat),
        lng: Number(r.geometry!.location!.lng),
      },
      addressComponents: parseGoogleAddressComponents(r.address_components),
      source: 'google_maps',
      accuracyMeters: null,
      verified: false,
      updatedAt: new Date().toISOString(),
    }));
}

export async function reverseGeocodeWithGoogle(
  params: { lat: number; lng: number; language?: string; apiKey: string },
  fetchPort: GoogleFetchPort = defaultFetch,
): Promise<NormalizedLocationDto> {
  if (!isValidLatLng(params.lat, params.lng)) {
    throw Object.assign(new Error('Valid lat and lng are required'), { statusCode: 400 });
  }

  const qs = new URLSearchParams({
    latlng: `${params.lat},${params.lng}`,
    language: params.language || 'en',
    key: params.apiKey,
  });

  const res = await fetchPort(`https://maps.googleapis.com/maps/api/geocode/json?${qs.toString()}`);
  if (!res.ok) {
    recordLocationUsage('geocoding_reverse', 'error');
    throw Object.assign(new Error(`Google Reverse Geocoding failed: ${res.status}`), { statusCode: 502 });
  }

  const data = (await res.json()) as {
    status?: string;
    results?: Array<{
      place_id?: string;
      formatted_address?: string;
      address_components?: GoogleAddressComponentRaw[];
    }>;
  };

  if (data.status && data.status !== 'OK') {
    recordLocationUsage('geocoding_reverse', 'error');
    throw Object.assign(new Error(`Google Reverse Geocoding status: ${data.status}`), { statusCode: 502 });
  }

  const top = data.results?.[0];
  if (!top) {
    throw Object.assign(new Error('No reverse geocode results'), { statusCode: 404 });
  }

  recordLocationUsage('geocoding_reverse', 'miss');
  return {
    placeId: top.place_id ?? null,
    formattedAddress: String(top.formatted_address ?? ''),
    coordinates: { lat: params.lat, lng: params.lng },
    addressComponents: parseGoogleAddressComponents(top.address_components),
    source: 'google_maps',
    accuracyMeters: null,
    verified: false,
    updatedAt: new Date().toISOString(),
  };
}

export async function computeGoogleRoute(
  params: {
    origin: { lat: number; lng: number };
    destination: { lat: number; lng: number };
    travelMode?: 'TWO_WHEELER' | 'DRIVE';
    trafficAware?: boolean;
    tenantId?: string;
    apiKey: string;
  },
  fetchPort: GoogleFetchPort = defaultFetch,
): Promise<GoogleRouteResult> {
  if (!isValidLatLng(params.origin.lat, params.origin.lng) || !isValidLatLng(params.destination.lat, params.destination.lng)) {
    throw Object.assign(new Error('Valid origin and destination coordinates are required'), { statusCode: 400 });
  }

  const mode = params.travelMode ?? 'TWO_WHEELER';
  const dedupeKey = `${params.tenantId || 'global'}:${mode}:${params.origin.lat.toFixed(4)},${params.origin.lng.toFixed(4)}->${params.destination.lat.toFixed(4)},${params.destination.lng.toFixed(4)}`;
  const inflight = inFlightRoutes.get(dedupeKey);
  if (inflight) {
    recordLocationUsage('routes_compute', 'hit');
    return inflight;
  }

  const promise = (async (): Promise<GoogleRouteResult> => {
    const res = await fetchPort('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': params.apiKey,
        'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline',
      },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: params.origin.lat, longitude: params.origin.lng } } },
        destination: { location: { latLng: { latitude: params.destination.lat, longitude: params.destination.lng } } },
        travelMode: mode,
        routingPreference: params.trafficAware ? 'TRAFFIC_AWARE' : 'TRAFFIC_UNAWARE',
      }),
    });

    if (!res.ok) {
      recordLocationUsage('routes_compute', 'error');
      throw Object.assign(new Error(`Google Routes API failed: ${res.status}`), { statusCode: 502 });
    }

    const json = (await res.json()) as {
      routes?: Array<{
        distanceMeters?: number;
        duration?: string;
        polyline?: { encodedPolyline?: string };
      }>;
    };
    const route = json.routes?.[0];
    if (!route) {
      recordLocationUsage('routes_compute', 'error');
      throw Object.assign(new Error('No route found'), { statusCode: 404 });
    }

    recordLocationUsage('routes_compute', 'miss');
    return {
      provider: 'google_routes',
      calculationMethod: 'google_routes',
      roadDistanceKm: Number(((route.distanceMeters ?? 0) / 1000).toFixed(2)),
      durationMinutes: parseDurationSeconds(route.duration),
      encodedPolyline: route.polyline?.encodedPolyline ?? null,
      trafficAware: Boolean(params.trafficAware),
      cached: false,
    };
  })();

  inFlightRoutes.set(dedupeKey, promise);
  try {
    return await promise;
  } finally {
    inFlightRoutes.delete(dedupeKey);
  }
}

export async function computeGoogleRouteMatrix(
  params: {
    origin: { lat: number; lng: number };
    destinations: ReadonlyArray<{ lat: number; lng: number }>;
    travelMode?: 'TWO_WHEELER' | 'DRIVE';
    trafficAware?: boolean;
    apiKey: string;
  },
  fetchPort: GoogleFetchPort = defaultFetch,
): Promise<GoogleRouteMatrixEntry[]> {
  if (!isValidLatLng(params.origin.lat, params.origin.lng)) {
    throw Object.assign(new Error('Valid origin coordinates are required'), { statusCode: 400 });
  }
  const shortlist = params.destinations.slice(0, MAX_MATRIX_DESTINATIONS);
  if (shortlist.length === 0) return [];

  const res = await fetchPort('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': params.apiKey,
      'X-Goog-FieldMask': 'originIndex,destinationIndex,duration,distanceMeters,condition',
    },
    body: JSON.stringify({
      origins: [{ waypoint: { location: { latLng: { latitude: params.origin.lat, longitude: params.origin.lng } } } }],
      destinations: shortlist.map((d) => ({
        waypoint: { location: { latLng: { latitude: d.lat, longitude: d.lng } } },
      })),
      travelMode: params.travelMode ?? 'TWO_WHEELER',
      routingPreference: params.trafficAware ? 'TRAFFIC_AWARE' : 'TRAFFIC_UNAWARE',
    }),
  });

  if (!res.ok) {
    recordLocationUsage('routes_matrix', 'error');
    throw Object.assign(new Error(`Google Route Matrix failed: ${res.status}`), { statusCode: 502 });
  }

  recordLocationUsage('routes_matrix', 'miss');
  const rows = (await res.json()) as Array<{
    destinationIndex?: number;
    distanceMeters?: number;
    duration?: string;
    condition?: string;
  }>;

  return (Array.isArray(rows) ? rows : []).map((row) => ({
    destinationIndex: Number(row.destinationIndex ?? 0),
    serviceable: row.condition === 'ROUTE_EXISTS',
    roadDistanceKm:
      row.condition === 'ROUTE_EXISTS' && typeof row.distanceMeters === 'number'
        ? Number((row.distanceMeters / 1000).toFixed(2))
        : null,
    durationMinutes:
      row.condition === 'ROUTE_EXISTS' ? parseDurationSeconds(row.duration) : null,
    status: row.condition === 'ROUTE_EXISTS' ? 'OK' : 'NOT_FOUND',
  }));
}

export function clearGoogleMapsCaches(): void {
  inFlightPlaceDetails.clear();
  inFlightRoutes.clear();
}
