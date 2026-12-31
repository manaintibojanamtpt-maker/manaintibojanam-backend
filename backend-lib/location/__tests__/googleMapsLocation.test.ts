import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clearReverseGeocodeCache } from '../cache.js';
import {
  getGoogleMapsDiagnostics,
  getGoogleMapsServerApiKey,
  isValidLatLng,
} from '../googleMapsConfig.js';
import {
  clearGoogleMapsCaches,
  computeGoogleRoute,
  getPlaceDetailsWithGoogle,
} from '../googleMapsProvider.js';
import {
  autocompleteAddressUnified,
  computeRouteMatrixUnified,
  computeRouteUnified,
  reverseGeocodeUnified,
} from '../locationIntelligenceService.js';
import {
  checkLocationServiceability,
  checkLocationServiceabilityAuthoritative,
  toMarketplaceServiceabilityResult,
} from '../serviceability.js';
import { getLocationUsageReport, resetLocationUsageReport } from '../usageTracker.js';

describe('Google Maps Location Intelligence', () => {
  beforeEach(() => {
    clearGoogleMapsCaches();
    clearReverseGeocodeCache();
    resetLocationUsageReport();
    delete process.env.GOOGLE_PLACES_ENABLED;
    delete process.env.GOOGLE_ROUTES_ENABLED;
    delete process.env.GMAPS_SERVER_API_KEY;
    delete process.env.GOOGLE_MAPS_SERVER_API_KEY;
  });

  it('reads GOOGLE_MAPS_SERVER_API_KEY, validates coords, and never exposes secrets', () => {
    assert.equal(isValidLatLng(18.5362, 73.894), true);
    assert.equal(isValidLatLng(0, 0), false);
    assert.equal(isValidLatLng(91, 73), false);
    assert.equal(isValidLatLng(Number.NaN, 73), false);

    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'secret-render-prod-key';
    process.env.GOOGLE_PLACES_ENABLED = 'true';
    assert.equal(getGoogleMapsServerApiKey(), 'secret-render-prod-key');
    const diag = getGoogleMapsDiagnostics();
    assert.equal(diag.serverKeyConfigured, true);
    assert.equal(diag.primaryProvider, 'google_maps');
    assert.equal(JSON.stringify(diag).includes('secret-render-prod-key'), false);
    assert.equal(JSON.stringify(getLocationUsageReport()).includes('secret-render-prod-key'), false);
  });

  it('uses Places Autocomplete (New) with sessionToken and falls back to Nominatim on failure', async () => {
    process.env.GMAPS_SERVER_API_KEY = 'test-key';
    process.env.GOOGLE_PLACES_ENABLED = 'true';

    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    const okFetch = async (url: string, init?: RequestInit) => {
      seenUrl = url;
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          suggestions: [
            {
              placePrediction: {
                placeId: 'ChIJ123',
                text: { text: 'Koregaon Park, Pune' },
                structuredFormat: {
                  mainText: { text: 'Koregaon Park' },
                  secondaryText: { text: 'Pune, Maharashtra' },
                },
                types: ['sublocality'],
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const res = await autocompleteAddressUnified(
      { input: 'Koregaon', sessionToken: 'tok-1', lat: 18.53, lng: 73.89 },
      okFetch,
    );
    assert.equal(res.provider, 'google_maps');
    assert.equal(seenUrl.includes('places:autocomplete'), true);
    assert.equal(seenHeaders['X-Goog-Api-Key'], 'test-key');
    assert.equal(res.predictions[0]?.placeId, 'ChIJ123');

    // Never fall back to Nominatim for live autocomplete; signal manual entry instead
    let nominatimCalled = false;
    const fallbackFetch = async (url: string) => {
      if (url.includes('nominatim')) nominatimCalled = true;
      return new Response('quota', { status: 429 });
    };
    const fb = await autocompleteAddressUnified({ input: 'Koregaon' }, fallbackFetch);
    assert.equal(nominatimCalled, false);
    assert.equal(fb.provider, 'unavailable');
    assert.equal(fb.manualEntryRequired, true);
    assert.equal(fb.predictions.length, 0);
    assert.equal(getLocationUsageReport().fallbackCount, 1);
  });

  it('deduplicates concurrent Place Details requests without persistent caching and uses minimal field mask', async () => {
    let calls = 0;
    const fetchPort = async (_url: string, init?: RequestInit) => {
      calls += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers['X-Goog-FieldMask'], 'id,displayName,formattedAddress,location,addressComponents');
      await new Promise((r) => setTimeout(r, 15));
      return new Response(
        JSON.stringify({
          id: 'ChIJ_KP',
          formattedAddress: 'Lane 7, Koregaon Park, Pune, Maharashtra 411001, India',
          location: { latitude: 18.5362, longitude: 73.894 },
          addressComponents: [
            { longText: 'Lane 7', types: ['route'] },
            { longText: 'Koregaon Park', types: ['sublocality_level_1'] },
            { longText: 'Pune', types: ['locality'] },
            { longText: 'Maharashtra', types: ['administrative_area_level_1'] },
            { longText: '411001', types: ['postal_code'] },
          ],
        }),
        { status: 200 },
      );
    };

    const [first, second] = await Promise.all([
      getPlaceDetailsWithGoogle({ placeId: 'ChIJ_KP', sessionToken: 's1', apiKey: 'k' }, fetchPort),
      getPlaceDetailsWithGoogle({ placeId: 'ChIJ_KP', sessionToken: 's1', apiKey: 'k' }, fetchPort),
    ]);

    assert.equal(calls, 1);
    assert.equal(first.addressComponents.pincode, '411001');
    assert.equal(first.addressComponents.city, 'Pune');
    assert.equal(second.placeId, 'ChIJ_KP');
    assert.equal(getLocationUsageReport().cacheHits, 1);
  });

  it('deduplicates concurrent Google Routes without persistent caching and falls back to haversine when disabled', async () => {
    const origin = { lat: 18.5362, lng: 73.894 };
    const destination = { lat: 18.5204, lng: 73.8567 };

    // Disabled -> honest fallback
    const disabledRes = await computeRouteUnified({ origin, destination });
    assert.equal(disabledRes.provider, 'haversine_fallback');
    assert.equal(disabledRes.authoritativeRoad, false);
    assert.equal(disabledRes.roadDistanceKm, null);
    assert.ok(disabledRes.straightLineDistanceKm > 0);

    // Enabled -> Google Routes + in-flight deduplication
    process.env.GMAPS_SERVER_API_KEY = 'k';
    process.env.GOOGLE_ROUTES_ENABLED = 'true';
    let routeCalls = 0;
    const routeFetch = async () => {
      routeCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(
        JSON.stringify({
          routes: [{ distanceMeters: 5420, duration: '960s', polyline: { encodedPolyline: 'abc123' } }],
        }),
        { status: 200 },
      );
    };

    const [r1, r2] = await Promise.all([
      computeGoogleRoute({ origin, destination, trafficAware: true, apiKey: 'k' }, routeFetch),
      computeGoogleRoute({ origin, destination, trafficAware: true, apiKey: 'k' }, routeFetch),
    ]);
    assert.equal(routeCalls, 1);
    assert.equal(r1.roadDistanceKm, 5.42);
    assert.equal(r1.durationMinutes, 16);
    assert.equal(r2.roadDistanceKm, 5.42);

    // Route matrix shortlist cap <= 10
    const destinations = Array.from({ length: 12 }, (_, i) => ({ id: `k${i}`, lat: 18.52 + i * 0.001, lng: 73.85 }));
    const matrix = await computeRouteMatrixUnified(
      { origin, destinations },
      async (_u, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        assert.equal(body.destinations.length, 10);
        return new Response(
          JSON.stringify(
            body.destinations.map((_: unknown, idx: number) => ({
              destinationIndex: idx,
              distanceMeters: 2000 + idx * 100,
              duration: '600s',
              condition: 'ROUTE_EXISTS',
            })),
          ),
          { status: 200 },
        );
      },
    );
    assert.equal(matrix.length, 10);
    assert.equal(matrix[0]?.authoritativeRoad, true);
  });

  it('reverse geocodes with Google Maps when enabled and falls back cleanly', async () => {
    process.env.GMAPS_SERVER_API_KEY = 'k';
    process.env.GOOGLE_PLACES_ENABLED = 'true';
    const res = await reverseGeocodeUnified(
      { lat: 18.5362, lng: 73.894 },
      async () =>
        new Response(
          JSON.stringify({
            status: 'OK',
            results: [
              {
                place_id: 'ChIJ_REV',
                formatted_address: 'Koregaon Park, Pune, Maharashtra 411001, India',
                address_components: [
                  { long_name: 'Koregaon Park', types: ['sublocality_level_1'] },
                  { long_name: 'Pune', types: ['locality'] },
                  { long_name: '411001', types: ['postal_code'] },
                ],
              },
            ],
          }),
          { status: 200 },
        ),
    );
    assert.equal(res.provider, 'google_maps');
    assert.equal(res.normalized.placeId, 'ChIJ_REV');
    assert.equal(res.text.pincode, '411001');
  });

  it('uses Google Routes road distance as authoritative delivery-fee calculation and exposes Coming Soon when unserviceable', async () => {
    const svc = checkLocationServiceability({
      lat: 18.5362,
      lng: 73.894,
      kitchenId: 'inti-bojanam',
      kitchenLat: 18.5204,
      kitchenLng: 73.8567,
      deliveryConfig: { freeRadius: 2, paidRadius: 5, maxRadius: 8, baseFee: 30, perKmCharge: 10 },
    });
    assert.equal(svc.isServiceable, true);
    assert.equal(svc.deliveryFee, 30);

    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'secret-render-prod-key';
    process.env.GOOGLE_ROUTES_ENABLED = 'true';
    // Road distance = 6.2 km -> exceeds paidRadius (5), within maxRadius (8) -> baseFee(30) + ceil(1.2)*10 = 50
    const authSvc = await checkLocationServiceabilityAuthoritative(
      {
        lat: 18.5362,
        lng: 73.894,
        kitchenId: 'inti-bojanam',
        kitchenLat: 18.5204,
        kitchenLng: 73.8567,
        deliveryConfig: { freeRadius: 2, paidRadius: 5, maxRadius: 8, baseFee: 30, perKmCharge: 10 },
      },
      async () =>
        new Response(
          JSON.stringify({
            routes: [{ distanceMeters: 6200, duration: '1080s', polyline: { encodedPolyline: 'poly' } }],
          }),
          { status: 200 },
        ),
    );
    assert.equal(authSvc.calculationMethod, 'google_routes');
    assert.equal(authSvc.distanceKm, 6.2);
    assert.equal(authSvc.deliveryFee, 50);

    // Beyond maxRadius -> unserviceable + Coming Soon + Express Interest endpoint
    const outOfRange = await checkLocationServiceabilityAuthoritative(
      {
        lat: 18.5362,
        lng: 73.894,
        kitchenId: 'inti-bojanam',
        kitchenLat: 18.5204,
        kitchenLng: 73.8567,
        deliveryConfig: { freeRadius: 2, paidRadius: 5, maxRadius: 8, baseFee: 30, perKmCharge: 10 },
      },
      async () =>
        new Response(
          JSON.stringify({
            routes: [{ distanceMeters: 11200, duration: '1800s', polyline: { encodedPolyline: 'poly2' } }],
          }),
          { status: 200 },
        ),
    );
    assert.equal(outOfRange.isServiceable, false);
    const mpOut = toMarketplaceServiceabilityResult(outOfRange, 25);
    assert.equal(mpOut.comingSoon, true);
    assert.equal(mpOut.expressInterestEndpoint, '/api/location/express-interest');
  });
});
