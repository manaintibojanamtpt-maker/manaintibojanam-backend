# Google Maps Platform Billing, Quota & Cost Safeguards (`bhojanos-prod`)

## 1. Important Principle
A Google Cloud Billing budget alert is **not** a hard spending cap. You MUST configure **API-specific quotas** in Google Cloud Console (`APIs & Services → Enabled APIs & services → Quotas & System Limits`) in addition to billing alerts.

---

## 2. Recommended Quotas (Start Conservative, Scale with Traffic)

| API | Recommended Daily Cap (Launch) | Per-Minute Cap | Cost Safeguard in Code |
|---|---|---|---|
| Maps JavaScript API | 10,000 map loads/day | 300/min | Lazy-load map only when picker/tracking/zone tab opens |
| Places API (New) — Autocomplete | 5,000 requests/day | 120/min | Debounce 350ms + min 3 chars + UUID session tokens |
| Places API (New) — Place Details | 2,500 requests/day | 60/min | Minimal `X-Goog-FieldMask` (`id,displayName,formattedAddress,location,addressComponents`) + 24h cache |
| Geocoding API | 5,000 requests/day | 120/min | Rounded `lat.toFixed(5):lng.toFixed(5)` 24h TTL cache |
| Routes API (`computeRoutes` / `computeRouteMatrix`) | 3,000 requests/day | 60/min | 10-min TTL route cache + shortlist cap (`<= 10` kitchens) |
| Maps SDK for Android / iOS | Uncapped loads (free mobile map display) | — | Only mount map in picker & tracking screens |

---

## 3. Billing Alerts Setup (`bhojanos-prod`)

1. Go to **Google Cloud Console → Billing → Budgets & alerts**.
2. Create budget scoped to project `bhojanos-prod` and Google Maps Platform products.
3. Set alert thresholds at **25%**, **50%**, **80%**, and **100%** of monthly trial/target budget.
4. Route notifications to engineering & ops emails.

---

## 4. Application-Level Safeguards Implemented

- **Session Tokens:** `AutocompleteSessionToken` passed across `autocomplete` -> `place-details` so typing keystrokes are billed as a single session rather than per-character SKU calls.
- **Minimal Field Masks:** `X-Goog-FieldMask` never uses `*`.
- **Terms-Compliant Request Handling:**
  - In-flight request deduplication for Place Details and Routes API (`computeRoutes`) — **no persistent caching** of Place Details or Routes responses.
  - Nominatim reverse-geocode rate-limited cache (`24h` TTL) for non-Google fallback only; **no Nominatim live autocomplete**.
  - Route Matrix shortlist cap (`<= 10` destinations).
- **Telemetry:** `GET /api/location/usage` tracks per-category request counts, deduplication/cache hits, cache hit rate, and error counts without logging sensitive customer street addresses.
