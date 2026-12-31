# Google Maps Platform Migration & Backfill Plan

## 1. Firestore Schema Compatibility

Existing collections remain untouched in structure:
- Customer addresses: `customers/{uid}/addresses/{addressId}`
- Tenant/kitchen location: `tenants/{tenantId}` (`location: { address, city, state, pincode, lat, lng, ... }`)

New optional fields (additive only, backwards-compatible):
- `placeId?: string`
- `source?: 'google_maps' | 'nominatim' | 'gps' | 'map_pin' | 'manual' | 'legacy'`
- `verified?: boolean`
- `accuracyMeters?: number | null`
- `updatedAt?: Timestamp | string`

## 2. Idempotent Legacy Address Backfill

- Script: `scripts/location/backfill-legacy-addresses.mjs` (dry-run by default; `--apply` required to write).
- **Rules:**
  1. Never overwrite or mutate existing `lat`/`lng` coordinates on legacy addresses.
  2. Never overwrite customer-entered `flat`, `building`, or `landmark`.
  3. Only tag missing metadata (`source: 'legacy'`, `verified: false`) idempotently.
  4. Emit audit summary (`scanned`, `updated`, `skipped`, `errors`).
- **Rollback:** Because the backfill only adds `source: 'legacy'` and `verified: false` when absent, rollback simply removes those two fields for records with `backfillTag` if ever needed.

## 3. Rollout Sequence

1. **Development & Automated Tests:** Enable flags locally, run unit + integration + Playwright tests.
2. **Staging / Preview:** Deploy backend to staging and OrderBhojan Web to Firebase preview channel with `GOOGLE_PLACES_ENABLED=true`, `GOOGLE_MAPS_WEB_ENABLED=true`.
3. **Owner Testing:** Enable `GOOGLE_MAPS_OWNER_DASHBOARD_ENABLED=true` for internal kitchens (`inti-bojanam` / `mana-inti`).
4. **Flutter Debug & RC:** Build Android debug/release-candidate APK with `GMAPS_ORDERBHOJAN_ANDROID` and `GOOGLE_MAPS_FLUTTER_ENABLED=true`.
5. **Production Rollout:** Enable flags progressively only after explicit release approval.
