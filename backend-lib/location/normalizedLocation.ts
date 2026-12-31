/**
 * Canonical normalized location DTO shared across BhojanOS, OrderBhojan Web, and Flutter.
 */

export interface NormalizedAddressComponents {
  readonly flat: string;
  readonly building: string;
  readonly street: string;
  readonly area: string;
  readonly landmark: string;
  readonly city: string;
  readonly district: string;
  readonly state: string;
  readonly pincode: string;
  readonly country: string;
}

export interface NormalizedLocationDto {
  readonly placeId: string | null;
  readonly formattedAddress: string;
  readonly coordinates: {
    readonly lat: number;
    readonly lng: number;
  };
  readonly addressComponents: NormalizedAddressComponents;
  readonly source: 'google_maps' | 'nominatim' | 'gps' | 'map_pin' | 'manual';
  readonly accuracyMeters: number | null;
  readonly verified: boolean;
  readonly updatedAt: string | null;
}

export interface GoogleAddressComponentRaw {
  readonly longText?: string;
  readonly shortText?: string;
  readonly long_name?: string;
  readonly short_name?: string;
  readonly types?: readonly string[];
}

function pickComponent(
  components: readonly GoogleAddressComponentRaw[],
  candidateTypes: readonly string[],
): string {
  for (const type of candidateTypes) {
    const match = components.find((c) => Array.isArray(c.types) && c.types.includes(type));
    if (match) {
      const value = match.longText ?? match.long_name ?? match.shortText ?? match.short_name ?? '';
      if (value.trim()) return value.trim();
    }
  }
  return '';
}

export function parseGoogleAddressComponents(
  components: readonly GoogleAddressComponentRaw[] | undefined,
): NormalizedAddressComponents {
  const list = Array.isArray(components) ? components : [];
  return {
    flat: pickComponent(list, ['subpremise']),
    building: pickComponent(list, ['premise', 'street_number']),
    street: pickComponent(list, ['route']),
    area: pickComponent(list, ['sublocality_level_1', 'sublocality_level_2', 'sublocality', 'neighborhood']),
    landmark: pickComponent(list, ['point_of_interest', 'establishment']),
    city: pickComponent(list, ['locality', 'administrative_area_level_3']),
    district: pickComponent(list, ['administrative_area_level_2']),
    state: pickComponent(list, ['administrative_area_level_1']),
    pincode: pickComponent(list, ['postal_code']),
    country: pickComponent(list, ['country']) || 'India',
  };
}
