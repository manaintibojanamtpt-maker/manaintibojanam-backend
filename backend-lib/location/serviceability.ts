import {
  computeDistanceKm,
  computeServiceability,
  computeServiceabilityForDistance,
  kitchenConfigFromDeliveryConfig,
  type KitchenDeliveryConfig,
} from '../../packages/location-core/src/serviceability.js';
import type { Serviceability } from '../../packages/location-core/src/types.js';
import {
  DEFAULT_PREP_TIME_MINUTES,
  estimateDeliveryEtaMinutes,
} from '../marketplace/etaEstimate.js';
import { getGoogleMapsFeatureFlags, getGoogleMapsServerApiKey } from './googleMapsConfig.js';
import { computeGoogleRoute, type GoogleFetchPort } from './googleMapsProvider.js';
import { recordLocationUsage } from './usageTracker.js';

export type ServiceabilityInput = {
  lat: number;
  lng: number;
  kitchenId?: string;
  kitchenLat?: number;
  kitchenLng?: number;
  prepTime?: number;
  deliveryConfig?: {
    freeRadius?: number;
    paidRadius?: number;
    maxRadius?: number;
    baseFee?: number;
    perKmCharge?: number;
    prepTime?: number;
  } | null;
};

export function checkLocationServiceability(input: ServiceabilityInput): Serviceability {
  if (!Number.isFinite(input.lat) || !Number.isFinite(input.lng) || (input.lat === 0 && input.lng === 0)) {
    return {
      isServiceable: false,
      distanceKm: 0,
      deliveryFee: 0,
      currency: 'INR',
      reason: 'NO_KITCHEN_COORDS',
    };
  }

  const kitchenId = input.kitchenId || 'default';
  const kitchenLat = input.kitchenLat;
  const kitchenLng = input.kitchenLng;

  if (!Number.isFinite(kitchenLat) || !Number.isFinite(kitchenLng)) {
    return {
      isServiceable: false,
      distanceKm: 0,
      deliveryFee: 0,
      currency: 'INR',
      kitchenId,
      reason: 'NO_KITCHEN_COORDS',
    };
  }

  const config: KitchenDeliveryConfig = kitchenConfigFromDeliveryConfig(
    kitchenId,
    kitchenLat!,
    kitchenLng!,
    input.deliveryConfig,
  );

  return computeServiceability(config, input.lat, input.lng);
}

export interface AuthoritativeServiceability {
  readonly isServiceable: boolean;
  readonly distanceKm: number;
  readonly deliveryFee: number | null;
  readonly currency: 'INR';
  readonly kitchenId?: string;
  readonly zoneId?: string;
  readonly reason: 'OK' | 'OUT_OF_RADIUS' | 'NO_KITCHEN_COORDS' | 'QUOTE_UNAVAILABLE';
  readonly quoteAvailable: boolean;
  readonly retryable?: boolean;
  readonly calculationMethod: 'google_routes' | 'google_routes_unavailable';
  readonly durationMinutes?: number;
  readonly encodedPolyline?: string | null;
}

/**
 * Evaluates serviceability and delivery fee using Google Routes road distance
 * as the ONLY authoritative distance provider, preserving tenant-specific fee tiers.
 * Never falls back to Haversine for delivery fees; returns QUOTE_UNAVAILABLE (retryable)
 * when Google Routes is disabled, unconfigured, or fails.
 */
export async function checkLocationServiceabilityAuthoritative(
  input: ServiceabilityInput,
  fetchPort?: GoogleFetchPort,
): Promise<AuthoritativeServiceability> {
  if (!Number.isFinite(input.lat) || !Number.isFinite(input.lng) || (input.lat === 0 && input.lng === 0)) {
    return {
      isServiceable: false,
      distanceKm: 0,
      deliveryFee: null,
      currency: 'INR',
      kitchenId: input.kitchenId,
      reason: 'NO_KITCHEN_COORDS',
      quoteAvailable: false,
      retryable: false,
      calculationMethod: 'google_routes_unavailable',
    };
  }

  const kitchenId = input.kitchenId || 'default';
  const kitchenLat = input.kitchenLat;
  const kitchenLng = input.kitchenLng;

  if (!Number.isFinite(kitchenLat) || !Number.isFinite(kitchenLng) || (kitchenLat === 0 && kitchenLng === 0)) {
    return {
      isServiceable: false,
      distanceKm: 0,
      deliveryFee: null,
      currency: 'INR',
      kitchenId,
      reason: 'NO_KITCHEN_COORDS',
      quoteAvailable: false,
      retryable: false,
      calculationMethod: 'google_routes_unavailable',
    };
  }

  const config: KitchenDeliveryConfig = kitchenConfigFromDeliveryConfig(
    kitchenId,
    kitchenLat!,
    kitchenLng!,
    input.deliveryConfig,
  );

  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (!flags.GOOGLE_ROUTES_ENABLED || !apiKey) {
    return {
      isServiceable: false,
      distanceKm: 0,
      deliveryFee: null,
      currency: 'INR',
      kitchenId,
      reason: 'QUOTE_UNAVAILABLE',
      quoteAvailable: false,
      retryable: true,
      calculationMethod: 'google_routes_unavailable',
    };
  }

  try {
    const route = await computeGoogleRoute(
      {
        origin: { lat: kitchenLat!, lng: kitchenLng! },
        destination: { lat: input.lat, lng: input.lng },
        travelMode: 'TWO_WHEELER',
        trafficAware: false,
        tenantId: kitchenId,
        apiKey,
      },
      fetchPort,
    );
    const feeResult = computeServiceabilityForDistance(config, route.roadDistanceKm);
    return {
      ...feeResult,
      reason: feeResult.reason ?? 'OK',
      quoteAvailable: true,
      retryable: false,
      calculationMethod: 'google_routes',
      durationMinutes: route.durationMinutes,
      encodedPolyline: route.encodedPolyline,
    };
  } catch {
    recordLocationUsage('routes_compute', 'fallback');
    return {
      isServiceable: false,
      distanceKm: 0,
      deliveryFee: null,
      currency: 'INR',
      kitchenId,
      reason: 'QUOTE_UNAVAILABLE',
      quoteAvailable: false,
      retryable: true,
      calculationMethod: 'google_routes_unavailable',
    };
  }
}

export function toMarketplaceServiceabilityResult(
  serviceability: {
    isServiceable: boolean;
    distanceKm: number;
    deliveryFee: number | null;
    reason?: string;
    quoteAvailable?: boolean;
    retryable?: boolean;
    calculationMethod?: string;
    durationMinutes?: number;
  },
  prepTimeMinutes: number = DEFAULT_PREP_TIME_MINUTES,
) {
  if (serviceability.reason === 'QUOTE_UNAVAILABLE' || serviceability.quoteAvailable === false) {
    return {
      delivery: false,
      pickup: true,
      comingSoon: false,
      quoteAvailable: false,
      retryable: true,
      calculationMethod: 'google_routes_unavailable' as const,
      message: 'Delivery quote temporarily unavailable. Please retry.',
      distanceKm: 0,
      deliveryFee: null,
      etaMinutes: undefined,
    };
  }

  const prepTime =
    Number.isFinite(prepTimeMinutes) && prepTimeMinutes > 0
      ? prepTimeMinutes
      : DEFAULT_PREP_TIME_MINUTES;

  const etaMinutes = serviceability.isServiceable
    ? serviceability.durationMinutes && serviceability.durationMinutes > 0
      ? { min: Math.round(prepTime + serviceability.durationMinutes), max: Math.round(prepTime + serviceability.durationMinutes + 10) }
      : estimateDeliveryEtaMinutes(prepTime, serviceability.distanceKm)
    : undefined;

  return {
    delivery: serviceability.isServiceable,
    pickup: true,
    comingSoon: !serviceability.isServiceable,
    quoteAvailable: true,
    retryable: false,
    ...(serviceability.isServiceable
      ? {}
      : {
          comingSoonMessage: 'We are coming soon to your area! Express interest to get notified.',
          expressInterestEndpoint: '/api/location/express-interest',
        }),
    calculationMethod: serviceability.calculationMethod ?? 'google_routes',
    message: serviceability.isServiceable
      ? 'Delivery available in your area'
      : serviceability.reason === 'OUT_OF_RADIUS'
        ? 'Outside delivery area for this restaurant — coming soon to your area'
        : 'Location required',
    distanceKm: serviceability.distanceKm,
    deliveryFee: serviceability.deliveryFee,
    etaMinutes,
  };
}
