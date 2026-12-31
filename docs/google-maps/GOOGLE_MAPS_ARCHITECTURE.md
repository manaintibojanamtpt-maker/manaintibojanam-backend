# Google Maps Platform Architecture — BhojanOS Ecosystem

## 1. High-Level Unified Architecture

```text
  OrderBhojan Web / PWA       OrderBhojan Flutter       BhojanOS Owner & Super Admin
  (Maps JS SDK for render)    (google_maps_flutter)     (Maps JS SDK for render)
            |                           |                           |
            +---------------------------+---------------------------+
                                        |
                                        v
                     Shared Backend Location Intelligence
                          (/api/location/* on Render)
                                        |
              +-------------------------+-------------------------+
              |                         |                         |
              v                         v                         v
     PlacesProvider            GeocodingProvider          RoutingProvider
  (Places API New)             (Geocoding API)           (Routes API v2)
              |                         |                         |
              +-------------------------+-------------------------+
                                        |
                        Fallback / Cache / Quota Layer
                    (TTL Cache + Nominatim + Usage Tracker)
                                        |
                                        v
                            Normalized Location DTO
                                        |
                                        v
                    Existing Haversine Delivery Engine
               (serviceability.ts + routeEngine.ts preserved)
```

## 2. Security & Boundary Rules

1. **Server-Privileged APIs:** Places Autocomplete (New), Place Details (New), Geocoding API, Routes API (`computeRoutes`), and Route Matrix (`computeRouteMatrix`) are called **only** from the backend using `GMAPS_SERVER` (never exposed to browser or mobile bundles).
2. **Client Map Rendering Keys:**
   - OrderBhojan Web uses `VITE_GOOGLE_MAPS_WEB_KEY` (`GMAPS_ORDERBHOJAN_WEB`, HTTP referrer-restricted).
   - BhojanOS Owner/Super Admin uses `VITE_GOOGLE_MAPS_BHOJANOS_WEB_KEY` (`GMAPS_BHOJANOS_WEB`, HTTP referrer-restricted).
   - Flutter Android uses `GMAPS_ORDERBHOJAN_ANDROID` via `AndroidManifest.xml` manifestPlaceholders (`com.bhojanos.customer` + SHA-1 restricted).
   - Flutter iOS uses `GMAPS_ORDERBHOJAN_IOS` via `Info.plist` / `AppDelegate.swift` (`com.bhojanos.orderbhojan` bundle ID restricted).
3. **Business Rule Preservation:**
   - Existing `computeServiceability` (`packages/location-core/src/serviceability.ts`) remains the authoritative straight-line radius eligibility & fee engine.
   - Google Routes API provides `roadDistanceKm`, `durationMinutes`, `encodedPolyline`, and `trafficAware` metadata separately (`calculationMethod: 'google_routes'`), never silently replacing Haversine thresholds.

## 3. Normalized Location Data Model

```json
{
  "placeId": "ChIJ...",
  "formattedAddress": "Koregaon Park, Pune, Maharashtra 411001, India",
  "coordinates": { "lat": 18.5362, "lng": 73.8940 },
  "addressComponents": {
    "flat": "",
    "building": "",
    "street": "",
    "area": "Koregaon Park",
    "landmark": "",
    "city": "Pune",
    "district": "Pune",
    "state": "Maharashtra",
    "pincode": "411001",
    "country": "India"
  },
  "source": "google_maps",
  "accuracyMeters": null,
  "verified": false,
  "updatedAt": "2026-12-31T08:30:00.000Z"
}
```

## 4. Feature Flags (Safe Defaults)

| Flag | Default | Scope |
|---|---|---|
| `GOOGLE_MAPS_WEB_ENABLED` | `false` | OrderBhojan Web interactive Google Map |
| `GOOGLE_MAPS_FLUTTER_ENABLED` | `false` | Flutter `google_maps_flutter` widget |
| `GOOGLE_PLACES_ENABLED` | `false` | Backend Places API (New) autocomplete & details |
| `GOOGLE_ROUTES_ENABLED` | `false` | Backend Routes API v2 & Route Matrix |
| `GOOGLE_MAPS_OWNER_DASHBOARD_ENABLED` | `false` | BhojanOS Owner & Super Admin interactive maps |
