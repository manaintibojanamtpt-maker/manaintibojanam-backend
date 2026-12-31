/**
 * Google Maps Platform runtime configuration, feature flags, and startup diagnostics.
 * Never returns or logs API secrets.
 */

export interface GoogleMapsFeatureFlags {
  readonly GOOGLE_MAPS_WEB_ENABLED: boolean;
  readonly GOOGLE_MAPS_FLUTTER_ENABLED: boolean;
  readonly GOOGLE_PLACES_ENABLED: boolean;
  readonly GOOGLE_ROUTES_ENABLED: boolean;
  readonly GOOGLE_MAPS_OWNER_DASHBOARD_ENABLED: boolean;
}

export interface GoogleMapsDiagnostics {
  readonly flags: GoogleMapsFeatureFlags;
  readonly serverKeyConfigured: boolean;
  readonly primaryProvider: 'google_maps' | 'nominatim';
  readonly fallbackProvider: 'nominatim';
}

function parseBoolFlag(raw: string | undefined): boolean {
  return String(raw ?? '').trim().toLowerCase() === 'true';
}

export function getGoogleMapsFeatureFlags(
  env: NodeJS.ProcessEnv = process.env,
): GoogleMapsFeatureFlags {
  return {
    GOOGLE_MAPS_WEB_ENABLED: parseBoolFlag(env.GOOGLE_MAPS_WEB_ENABLED),
    GOOGLE_MAPS_FLUTTER_ENABLED: parseBoolFlag(env.GOOGLE_MAPS_FLUTTER_ENABLED),
    GOOGLE_PLACES_ENABLED: parseBoolFlag(env.GOOGLE_PLACES_ENABLED),
    GOOGLE_ROUTES_ENABLED: parseBoolFlag(env.GOOGLE_ROUTES_ENABLED),
    GOOGLE_MAPS_OWNER_DASHBOARD_ENABLED: parseBoolFlag(env.GOOGLE_MAPS_OWNER_DASHBOARD_ENABLED),
  };
}

export function getGoogleMapsServerApiKey(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.GOOGLE_MAPS_SERVER_API_KEY || env.GMAPS_SERVER_API_KEY || '').trim();
}

export function getGoogleMapsDiagnostics(
  env: NodeJS.ProcessEnv = process.env,
): GoogleMapsDiagnostics {
  const flags = getGoogleMapsFeatureFlags(env);
  const serverKeyConfigured = getGoogleMapsServerApiKey(env).length > 0;
  const anyGoogleBackendFeature = flags.GOOGLE_PLACES_ENABLED || flags.GOOGLE_ROUTES_ENABLED;

  return {
    flags,
    serverKeyConfigured,
    primaryProvider: serverKeyConfigured && anyGoogleBackendFeature ? 'google_maps' : 'nominatim',
    fallbackProvider: 'nominatim',
  };
}

export function isValidLatLng(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  );
}
