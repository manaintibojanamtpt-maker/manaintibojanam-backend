# Google Maps Platform Implementation Audit

**Date:** 2026-12-31  
**Google Cloud / Firebase Project:** `bhojanos-prod`  
**Audit Scope:** BhojanOS Backend & Owner/Super-Admin Dashboard (`manaintibojanam-backend`), OrderBhojan Customer Web/PWA (`orderbhojan`), OrderBhojan Flutter Mobile (`orderbhojan/flutter_app`).

---

## 1. Repository & Branch Topology

| Application / Component | Authoritative Repository | Baseline Branch / Commit | Isolated Feature Branch / Worktree |
|---|---|---|---|
| Shared Backend, Location SDK, Owner Dashboard, Super Admin | `manaintibojanamtpt-maker/manaintibojanam-backend` | `release/aparna-v4-production` (`42bd7e1f`) | `feat/google-maps-platform-integration` (`wt-gmaps-backend`) |
| OrderBhojan Customer Web / PWA (Dec 29 UI + PR #16) | `manaintibojanamtpt-maker/orderbhojan` | `restore/orderbhojan-dec29-voice-order-strip` (`db34bea`) | `feat/google-maps-web-integration` (`wt-gmaps-web`) |
| OrderBhojan Flutter Android / iOS | `manaintibojanamtpt-maker/orderbhojan` (`flutter_app/`) | `fix/orderbhojan-firebase-deployment-alignment` (`c15b4f2`) | `feat/google-maps-flutter-integration` (`wt-gmaps-flutter`) |

> Note: `inti-bojanam/backend/deliveryEngine.ts` does not exist as a separate directory in this workspace; the authoritative tenant delivery, serviceability, and routing engine lives in `manaintibojanam-backend/backend-lib/location/serviceability.ts`, `manaintibojanam-backend/packages/location-core/src/serviceability.ts`, and `manaintibojanam-backend/backend-lib/delivery/routeEngine.ts`.

---

## 2. Existing Location & Delivery Architecture

### A. Backend (`manaintibojanam-backend`)
- **HTTP Route Registration:** `backend-lib/location/registerLocationRoutes.ts` mounted at `/api/location` in `server.ts:3678`:
  - `GET /api/location/reverse` → `api/location/reverse.ts` → `backend-lib/location/reverseGeocode.ts` (Nominatim + in-memory cache `backend-lib/location/cache.ts` + rate limiter `backend-lib/location/rateLimit.ts`)
  - `GET /api/location/search` → `api/location/search.ts` → `backend-lib/location/forwardGeocode.ts` (Nominatim)
  - `POST /api/location/serviceability` → `api/location/serviceability.ts` → `backend-lib/location/serviceability.ts` → `packages/location-core/src/serviceability.ts` (`computeServiceability` using `geolib.getDistance`)
- **Delivery & Route Engine:** `backend-lib/delivery/routeEngine.ts` defines `RouteEngineRequest`, `RoadRouteProviderRequest`, `RouteResult` (`ROAD` | `STRAIGHT_LINE` | `UNAVAILABLE`). Currently no live external `ROAD` routing provider is wired, so `ROAD` returns `UNAVAILABLE` and straight-line eligibility uses Haversine.
- **Shared Location SDK:** `src/sdk/location/` defines `LocationSDK`, `GeocodingProvider` (`src/sdk/location/providers/GeocodingProvider.ts`), `GeocodingProviderKind` (`src/sdk/location/types/branded.ts`), `AddressSearchResult`, `GeocodedAddress`, and `NominatimProvider`.
- **Canonical DTOs:** `packages/location-core/src/types.ts` defines `DeliveryAddressV2`, `AddressText`, `Coordinates`, `Serviceability`, and `DeliveryAddressMeta` (currently `provider: 'nominatim'`).

### B. BhojanOS Owner Dashboard & Super Admin (`manaintibojanam-backend/src/`)
- **Owner Kitchen Settings:** `src/pages/owner/OwnerSettings.tsx` (`activeTab === 'location'`)
  - Currently uses plain text inputs for `address`, `city`, `state`, `pincode`, `lat`, `lng`, `freeRadius`, `paidRadius`, `maxRadius`, plus a basic `navigator.geolocation.getCurrentPosition` button.
  - No interactive map, no Places autocomplete, no draggable kitchen marker, no visual delivery-radius rings, and no owner route/ETA intelligence panel.
- **Super Admin Command Center:** `src/pages/BhojanOSSuperAdmin.tsx`
  - Tracks `tenants` and `location?.lat` onboarding funnel metric (`Location Added`), but has no map overview of verified kitchens, invalid coordinates, or configured delivery radii.

### C. OrderBhojan Customer Web (`orderbhojan/src/`)
- **Location Feature Module:** `src/features/location/`
  - `ui/MapPinPicker.tsx`: Currently a simulated placeholder card with N/S/W/E nudge buttons and no interactive map.
  - `ui/LocationSelectorSheet.tsx` & `ui/AddressFormSheet.tsx`: Search + saved addresses + GPS.
  - `application/locationService.ts`: Coordinates GPS detection, reverse geocoding, guest session persistence, and Firestore `customers/{uid}/addresses` via `infrastructure/firestoreAddressRepo.ts`.
  - `infrastructure/marketplaceLocationClient.ts`: Calls `/api/location/reverse`, `/api/location/serviceability`, `/api/location/delivery-zone`, `/api/location/distance`.
- **Order Tracking:** `src/presentation/tracking/OrderBhojanTrackingPage.tsx` renders `TrackingActivePageView` without a live Google Map route/marker view.

### D. OrderBhojan Flutter App (`orderbhojan/flutter_app/`)
- **Identifiers:**
  - Android `applicationId` & `namespace`: `com.bhojanos.customer` (`flutter_app/android/app/build.gradle`)
  - Android permissions: `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, `INTERNET` (`AndroidManifest.xml`)
  - iOS `CFBundleIdentifier`: `com.bhojanos.orderbhojan` (`flutter_app/ios/Runner/Info.plist`)
- **Current Location UI:** `lib/features/home/presentation/widgets/map_pin_picker_sheet.dart` is a form + GPS + backend `/api/location/search` & `/api/location/reverse` sheet without `google_maps_flutter`.
- **Repository:** `lib/features/location/data/repositories/location_repository_impl.dart` calls `/api/location/search`, `/api/location/reverse`, and MethodChannel `com.bhojanos.customer/platform` (`getCurrentLocation`), and persists to Firestore `customers/{uid}/addresses` and `PreferencesService`.

---

## 3. Confirmed Integration Points & Gaps

1. **Backend Provider Abstraction:** Add `GoogleMapsProvider` (Places API New, Geocoding API, Routes API v2) behind `LocationProvider` / `GeocodingProvider` / `RoutingProvider` with automatic fallback to `NominatimProvider` (for geocoding/search) and `STRAIGHT_LINE` (labelled non-authoritative) when Google Maps is disabled or unavailable.
2. **Feature Flags:** Add `GOOGLE_MAPS_WEB_ENABLED`, `GOOGLE_MAPS_FLUTTER_ENABLED`, `GOOGLE_PLACES_ENABLED`, `GOOGLE_ROUTES_ENABLED`, and `GOOGLE_MAPS_OWNER_DASHBOARD_ENABLED` with safe defaults and startup diagnostics.
3. **Cost & Quota Controls:** Implement TTL caches (Places details, Geocoding, Routes), Places Autocomplete session tokens, minimal `X-Goog-FieldMask` headers, in-memory usage/SKU telemetry (`GET /api/location/usage`), and rate limiting.
4. **Web & Owner UI:** Upgrade `MapPinPicker.tsx`, `OrderBhojanTrackingPage.tsx`, `OwnerSettings.tsx`, and `BhojanOSSuperAdmin.tsx` with interactive Google Maps (and graceful fallback when `GOOGLE_MAPS_WEB_ENABLED` is off or SDK fails).
5. **Flutter Mobile:** Add `google_maps_flutter` to `pubspec.yaml`, configure Android `com.google.android.geo.API_KEY` manifest placeholder and iOS `GMSServices`, and upgrade `map_pin_picker_sheet.dart` and `order_tracking_screen.dart`.
