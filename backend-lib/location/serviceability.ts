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

export interface AuthoritativeServiceability extends Serviceability {
  readonly calculationMethod: 'google_routes' | 'haversine_fallback';
  readonly straightLineDistanceKm?: number;
  readonly durationMinutes?: number;
  readonly encodedPolyline?: string | null;
}

/**
 * Evaluates serviceability and delivery fee using Google Routes road distance
 * as the authoritative distance when GOOGLE_ROUTES_ENABLED=true and
 * GOOGLE_MAPS_SERVER_API_KEY is configured, preserving tenant-specific fee tiers.
 */
export async function checkLocationServiceabilityAuthoritative(
  input: ServiceabilityInput,
  fetchPort?: GoogleFetchPort,
): Promise<AuthoritativeServiceability> {
  if (!Number.isFinite(input.lat) || !Number.isFinite(input.lng) || (input.lat === 0 && input.lng === 0)) {
    return {
      ...checkLocationServiceability(input),
      calculationMethod: 'haversine_fallback',
    };
  }

  const kitchenId = input.kitchenId || 'default';
  const kitchenLat = input.kitchenLat;
  const kitchenLng = input.kitchenLng;

  if (!Number.isFinite(kitchenLat) || !Number.isFinite(kitchenLng)) {
    return {
      ...checkLocationServiceability(input),
      calculationMethod: 'haversine_fallback',
    };
  }

  const config: KitchenDeliveryConfig = kitchenConfigFromDeliveryConfig(
    kitchenId,
    kitchenLat!,
    kitchenLng!,
    input.deliveryConfig,
  );
  const straightLineDistanceKm = computeDistanceKm(kitchenLat!, kitchenLng!, input.lat, input.lng);

  const flags = getGoogleMapsFeatureFlags();
  const apiKey = getGoogleMapsServerApiKey();

  if (flags.GOOGLE_ROUTES_ENABLED && apiKey) {
    try {
      const route = await computeGoogleRoute(
        {
          origin: { lat: kitchenLat!, lng: kitchenLng! },
          destination: { lat: input.lat, lng: input.lng },
          travelMode: 'TWO_WHEELER',
          trafficAware: true,
          tenantId: kitchenId,
          apiKey,
        },
        fetchPort,
      );
      const feeResult = computeServiceabilityForDistance(config, route.roadDistanceKm);
      return {
        ...feeResult,
        calculationMethod: 'google_routes',
        straightLineDistanceKm,
        durationMinutes: route.durationMinutes,
        encodedPolyline: route.encodedPolyline,
      };
    } catch {
      recordLocationUsage('routes_compute', 'fallback');
    }
  }

  return {
    ...computeServiceability(config, input.lat, input.lng),
    calculationMethod: 'haversine_fallback',
    straightLineDistanceKm,
  };
}

export function toMarketplaceServiceabilityResult(
  serviceability: Serviceability & {
    calculationMethod?: 'google_routes' | 'haversine_fallback';
    durationMinutes?: number;
  },
  prepTimeMinutes: number = DEFAULT_PREP_TIME_MINUTES,
) {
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
    ...(serviceability.isServiceable
      ? {}
      : {
          comingSoonMessage: 'We are coming soon to your area! Express interest to get notified.',
          expressInterestEndpoint: '/api/location/express-interest',
        }),
    calculationMethod: serviceability.calculationMethod ?? 'haversine_fallback',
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
