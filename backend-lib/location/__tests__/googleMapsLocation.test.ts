import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { handleLocationExpressInterest, buildExpressInterestId } from '../../../api/location/expressInterest.js';
import { handleLocationRoute } from '../../../api/location/route.js';
import { handleLocationServiceability } from '../../../api/location/serviceability.js';
import { handleLocationUsage } from '../../../api/location/usage.js';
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
  searchAddressUnified,
} from '../locationIntelligenceService.js';
import { resetLocationRateLimits } from '../locationSecurity.js';
import {
  checkLocationServiceabilityAuthoritative,
  toMarketplaceServiceabilityResult,
} from '../serviceability.js';
import { getLocationUsageReport, resetLocationUsageReport } from '../usageTracker.js';

function createMockRes() {
  let statusCode = 200;
  let body: unknown = null;
  const headers: Record<string, string> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
    setHeader(k: string, v: string) {
      headers[k] = v;
    },
  } as unknown as Response;
  return { res, getStatus: () => statusCode, getBody: () => body as Record<string, any>, headers };
}

describe('Google Maps Location Intelligence (Production Hardened)', () => {
  beforeEach(() => {
    clearGoogleMapsCaches();
    clearReverseGeocodeCache();
    resetLocationUsageReport();
    resetLocationRateLimits();
    delete process.env.GOOGLE_PLACES_ENABLED;
    delete process.env.GOOGLE_ROUTES_ENABLED;
    delete process.env.GMAPS_SERVER_API_KEY;
    delete process.env.GOOGLE_MAPS_SERVER_API_KEY;
    delete process.env.LOCATION_AUTH_ENFORCE;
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

  it('uses Places Autocomplete (New) and never falls back to Nominatim', async () => {
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'test-key';
    process.env.GOOGLE_PLACES_ENABLED = 'true';

    const okFetch = async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers['X-Goog-Api-Key'], 'test-key');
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
    assert.equal(res.predictions[0]?.placeId, 'ChIJ123');

    let nominatimCalled = false;
    const fb = await autocompleteAddressUnified(
      { input: 'Koregaon' },
      async (url: string) => {
        if (url.includes('nominatim')) nominatimCalled = true;
        return new Response('quota', { status: 429 });
      },
    );
    assert.equal(nominatimCalled, false);
    assert.equal(fb.provider, 'unavailable');
    assert.equal(fb.manualEntryRequired, true);
  });

  it('removes Nominatim fallback from Google-only forward and reverse geocoding', async () => {
    await assert.rejects(() => searchAddressUnified({ query: 'Koregaon Park' }), { statusCode: 503 });
    await assert.rejects(() => reverseGeocodeUnified({ lat: 18.5362, lng: 73.894 }), { statusCode: 503 });
  });

  it('deduplicates concurrent Place Details requests without persistent caching', async () => {
    let calls = 0;
    const fetchPort = async (_url: string, init?: RequestInit) => {
      calls += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers['X-Goog-FieldMask'], 'id,displayName,formattedAddress,location,addressComponents');
      await new Promise((r) => setTimeout(r, 10));
      return new Response(
        JSON.stringify({
          id: 'ChIJ_KP',
          formattedAddress: 'Lane 7, Koregaon Park, Pune, Maharashtra 411001, India',
          location: { latitude: 18.5362, longitude: 73.894 },
          addressComponents: [
            { longText: 'Pune', types: ['locality'] },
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
    assert.equal(second.placeId, 'ChIJ_KP');
  });

  it('defaults Routes to TRAFFIC_UNAWARE, rejects when disabled, and never marks failed Route Matrix entries serviceable', async () => {
    const origin = { lat: 18.5362, lng: 73.894 };
    const destination = { lat: 18.5204, lng: 73.8567 };

    await assert.rejects(() => computeRouteUnified({ origin, destination }), { statusCode: 503 });
    await assert.rejects(() => computeRouteMatrixUnified({ origin, destinations: [destination] }), { statusCode: 503 });

    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'k';
    process.env.GOOGLE_ROUTES_ENABLED = 'true';

    let seenPref = '';
    const route = await computeGoogleRoute(
      { origin, destination, apiKey: 'k' },
      async (_u, init) => {
        seenPref = JSON.parse(String(init?.body ?? '{}')).routingPreference;
        return new Response(
          JSON.stringify({
            routes: [{ distanceMeters: 5420, duration: '960s', polyline: { encodedPolyline: 'abc' } }],
          }),
          { status: 200 },
        );
      },
    );
    assert.equal(seenPref, 'TRAFFIC_UNAWARE');
    assert.equal(route.roadDistanceKm, 5.42);

    const matrix = await computeRouteMatrixUnified(
      { origin, destinations: [{ id: 'k1', ...destination }] },
      async () =>
        new Response(
          JSON.stringify([{ destinationIndex: 0, condition: 'ROUTE_NOT_FOUND' }]),
          { status: 200 },
        ),
    );
    assert.equal(matrix[0]?.serviceable, false);
    assert.equal(matrix[0]?.authoritativeRoad, false);
  });

  it('returns retryable QUOTE_UNAVAILABLE without Haversine delivery-fee fallback when Google Routes is unavailable', async () => {
    const disabled = await checkLocationServiceabilityAuthoritative({
      lat: 18.5362,
      lng: 73.894,
      kitchenId: 'inti-bojanam',
      kitchenLat: 18.5204,
      kitchenLng: 73.8567,
      deliveryConfig: { freeRadius: 2, paidRadius: 5, maxRadius: 8, baseFee: 30, perKmCharge: 10 },
    });
    assert.equal(disabled.isServiceable, false);
    assert.equal(disabled.quoteAvailable, false);
    assert.equal(disabled.retryable, true);
    assert.equal(disabled.deliveryFee, null);
    assert.equal(disabled.reason, 'QUOTE_UNAVAILABLE');

    const mp = toMarketplaceServiceabilityResult(disabled, 25);
    assert.equal(mp.quoteAvailable, false);
    assert.equal(mp.retryable, true);
    assert.equal(mp.deliveryFee, null);
  });

  it('derives kitchen config exclusively from backend records and never client-supplied values', async () => {
    const { res, getStatus, getBody } = createMockRes();
    const req = {
      headers: {},
      ip: '127.0.0.1',
      body: {
        lat: 18.5362,
        lng: 73.894,
        kitchenLat: 18.5362,
        kitchenLng: 73.894,
        deliveryConfig: { freeRadius: 99, maxRadius: 99, baseFee: 0 },
      },
    } as unknown as Request;

    await handleLocationServiceability(req, res, undefined);
    assert.equal(getStatus(), 400);
    assert.equal(getBody().error.code, 'RESTAURANT_REQUIRED');
  });

  it('enforces consent, idempotency, and rate limiting on Express Interest', async () => {
    const id1 = buildExpressInterestId('user-1', 18.53621, 73.89401);
    const id2 = buildExpressInterestId('user-1', 18.53622, 73.89402);
    assert.equal(id1, id2);

    // Missing consent -> 400
    const noConsent = createMockRes();
    await handleLocationExpressInterest(
      { headers: {}, ip: '10.0.0.1', body: { lat: 18.53, lng: 73.89 } } as unknown as Request,
      noConsent.res,
    );
    assert.equal(noConsent.getStatus(), 400);
    assert.equal(noConsent.getBody().error.code, 'CONSENT_REQUIRED');

    // 5 valid requests allowed, 6th rate-limited -> 429
    for (let i = 0; i < 5; i++) {
      const ok = createMockRes();
      await handleLocationExpressInterest(
        { headers: {}, ip: '10.0.0.2', body: { lat: 18.53, lng: 73.89, consent: true } } as unknown as Request,
        ok.res,
      );
      assert.equal(ok.getStatus(), 200);
      assert.equal(ok.getBody().value.idempotent, true);
    }
    const limited = createMockRes();
    await handleLocationExpressInterest(
      { headers: {}, ip: '10.0.0.2', body: { lat: 18.53, lng: 73.89, consent: true } } as unknown as Request,
      limited.res,
    );
    assert.equal(limited.getStatus(), 429);
    assert.equal(limited.getBody().error.code, 'RATE_LIMITED');
  });

  it('enforces authentication on route and usage endpoints', async () => {
    const routeRes = createMockRes();
    await handleLocationRoute(
      { headers: {}, ip: '10.0.0.3', body: { origin: { lat: 18.5, lng: 73.8 }, destination: { lat: 18.6, lng: 73.9 } } } as unknown as Request,
      routeRes.res,
    );
    assert.equal(routeRes.getStatus(), 401);
    assert.equal(routeRes.getBody().error.code, 'UNAUTHENTICATED');

    const usageRes = createMockRes();
    await handleLocationUsage({ headers: {}, ip: '10.0.0.3' } as unknown as Request, usageRes.res);
    assert.equal(usageRes.getStatus(), 401);
  });
});
