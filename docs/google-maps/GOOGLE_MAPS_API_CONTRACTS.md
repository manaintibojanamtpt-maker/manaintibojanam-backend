# Google Maps Platform API Contracts — BhojanOS Ecosystem

All client applications (OrderBhojan Web, OrderBhojan Flutter, BhojanOS Owner/Super Admin) consume the same normalized contracts under `/api/location/*`.

---

## 1. Feature Flags & Diagnostics

### `GET /api/location/config`
Returns public runtime flags and provider status (never returns API secrets).
```json
{
  "ok": true,
  "value": {
    "flags": {
      "GOOGLE_MAPS_WEB_ENABLED": false,
      "GOOGLE_MAPS_FLUTTER_ENABLED": false,
      "GOOGLE_PLACES_ENABLED": false,
      "GOOGLE_ROUTES_ENABLED": false,
      "GOOGLE_MAPS_OWNER_DASHBOARD_ENABLED": false
    },
    "primaryProvider": "nominatim",
    "fallbackProvider": "nominatim",
    "serverKeyConfigured": false
  }
}
```

---

## 2. Places Autocomplete (New)

### `GET /api/location/autocomplete`
Query params:
- `q` / `input` (required, min 2 chars)
- `sessionToken` (optional, recommended UUID v4 per typing session)
- `lat`, `lng` (optional location bias)
- `radiusMeters` (optional bias radius, default `25000`)
- `country` (default `IN`)

Response:
```json
{
  "ok": true,
  "value": {
    "provider": "google_maps",
    "sessionToken": "uuid",
    "predictions": [
      {
        "placeId": "ChIJ...",
        "primaryText": "Koregaon Park",
        "secondaryText": "Pune, Maharashtra, India",
        "fullText": "Koregaon Park, Pune, Maharashtra, India",
        "types": ["sublocality", "political"]
      }
    ]
  }
}
```
Fallback when `GOOGLE_PLACES_ENABLED=false` or Google Places fails: maps `forwardGeocodeWithNominatim` results into `predictions` with `provider: "nominatim"`.

---

## 3. Place Details (New)

### `GET /api/location/place-details`
Query params:
- `placeId` (required)
- `sessionToken` (optional; closes the billing session)

Uses minimal `X-Goog-FieldMask`:
`id,displayName,formattedAddress,location,addressComponents`

Response: Normalized `NormalizedLocationDto` (`placeId`, `formattedAddress`, `coordinates`, `addressComponents`, `source: "google_maps"`, `accuracyMeters: null`, `verified: false`, `updatedAt`).

---

## 4. Forward & Reverse Geocoding

### `GET /api/location/search?q=...&limit=5&countryCodes=in`
Primary: Google Geocoding API (when `GOOGLE_PLACES_ENABLED` or `GOOGLE_MAPS_SERVER_API_KEY` is active and enabled). Fallback: Nominatim.

### `GET /api/location/reverse?lat=...&lng=...&language=en`
Primary: Google Geocoding API (`latlng`), cached by rounded coordinates (`rev:lat5:lng5`) with 24h TTL.
Fallback: Nominatim (`reverseGeocodeWithNominatim`).
Returns `{ ok: true, value: { text, meta, displayLabel, cacheKey, normalized } }`.

---

## 5. Routes API v2 & Route Matrix

### `POST /api/location/route`
Body:
```json
{
  "origin": { "lat": 18.5362, "lng": 73.8940 },
  "destination": { "lat": 18.5204, "lng": 73.8567 },
  "travelMode": "TWO_WHEELER",
  "trafficAware": true,
  "tenantId": "inti-bojanam"
}
```
Response:
```json
{
  "ok": true,
  "value": {
    "provider": "google_routes",
    "calculationMethod": "google_routes",
    "roadDistanceKm": 5.4,
    "durationMinutes": 16,
    "encodedPolyline": "...",
    "trafficAware": true,
    "cached": false
  }
}
```
Fallback when `GOOGLE_ROUTES_ENABLED=false` or Routes API fails: returns `provider: "haversine_fallback"`, `calculationMethod: "haversine_estimate"`, `authoritativeRoad: false`, `roadDistanceKm: null`, `straightLineDistanceKm`.

### `POST /api/location/route-matrix`
Body: `{ "origin": { lat, lng }, "destinations": [{ id, lat, lng }], "maxDestinations": 10 }`
Enforces shortlist cap (`<= 10` destinations) to protect SKU costs.

---

## 6. Serviceability (Preserved Haversine + Optional Road Info)

### `POST /api/location/serviceability`
Preserves `checkLocationServiceability` (Haversine radius eligibility & `deliveryConfig` fee rules). Optionally attaches `routeEstimate` when `includeRoute: true` and `GOOGLE_ROUTES_ENABLED=true`, without altering `isServiceable` or `deliveryFee`.

---

## 7. Usage & Cost Telemetry

### `GET /api/location/usage`
Returns in-memory SKU/category counters, cache hit rate, and error counts for Super Admin & Owner monitoring.
