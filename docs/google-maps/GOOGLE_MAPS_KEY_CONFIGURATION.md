# Google Maps Platform API Key & Secrets Configuration

**Google Cloud Project:** `bhojanos-prod`

> **Security Rule:** Never commit API keys to GitHub, never place `GMAPS_SERVER` in `.env.production` frontend bundles or mobile assets, and never log full secret values.

---

## 1. Required APIs to Enable in `bhojanos-prod`

Enable in **Google Cloud Console → APIs & Services → Library**:
1. **Maps JavaScript API**
2. **Places API (New)**
3. **Geocoding API**
4. **Routes API**
5. **Maps SDK for Android**
6. **Maps SDK for iOS** (when iOS build is active)

---

## 2. API Key Inventory & Restrictions

### A. `GMAPS_SERVER` (Backend Only — Render / Secret Manager)
- **Where stored:** Render Environment Variables (`GMAPS_SERVER_API_KEY` or `GOOGLE_MAPS_SERVER_API_KEY`) and/or Google Secret Manager (`projects/bhojanos-prod/secrets/gmaps-server-api-key`).
- **Application restriction:** None (Render uses dynamic outbound IPs; do not invent static IP restrictions. Protect via IAM / Secret Manager + server-side auth + rate limiting).
- **API restriction:** Restrict key to:
  - Places API (New)
  - Geocoding API
  - Routes API

### B. `GMAPS_ORDERBHOJAN_WEB` (OrderBhojan Customer Web)
- **Where stored:** `VITE_GOOGLE_MAPS_WEB_KEY` in OrderBhojan Web build environment.
- **Application restriction:** HTTP referrers (web sites):
  - `https://orderbhojan.web.app/*`
  - `https://orderbhojan.firebaseapp.com/*`
  - `https://orderbhojan--*.web.app/*` (Firebase preview channels)
  - `http://localhost:5173/*` (local dev)
  - `http://127.0.0.1:5173/*` (local dev)
- **API restriction:** Maps JavaScript API only.

### C. `GMAPS_BHOJANOS_WEB` (BhojanOS Owner Dashboard & Super Admin)
- **Where stored:** `VITE_GOOGLE_MAPS_BHOJANOS_WEB_KEY` in BhojanOS Web build environment (Vercel / Firebase).
- **Application restriction:** HTTP referrers (web sites):
  - `https://www.bhojanos.com/*`
  - `https://bhojanos.com/*`
  - `https://bhojanos-prod.web.app/*`
  - `http://localhost:5173/*`
- **API restriction:** Maps JavaScript API only.

### D. `GMAPS_ORDERBHOJAN_ANDROID` (OrderBhojan Flutter Android)
- **Where stored:** Local `flutter_app/android/local.properties` (`MAPS_API_KEY=...`) or CI secret injected via Gradle `manifestPlaceholders["MAPS_API_KEY"]`. Never commit `local.properties`.
- **Application restriction:** Android apps:
  - Package name: `com.bhojanos.customer`
  - Debug SHA-1: obtain via `cd flutter_app/android && ./gradlew signingReport` (or `keytool -list -v -keystore %USERPROFILE%\.android\debug.keystore -alias androiddebugkey`)
  - Release SHA-1: obtain from your release keystore / Google Play App Signing certificate.
- **API restriction:** Maps SDK for Android only.

### E. `GMAPS_ORDERBHOJAN_IOS` (OrderBhojan Flutter iOS)
- **Where stored:** Xcode build setting / untracked `Secrets.xcconfig` (`GMAPS_IOS_API_KEY`).
- **Application restriction:** iOS apps:
  - Bundle ID: `com.bhojanos.orderbhojan`
- **API restriction:** Maps SDK for iOS only.

---

## 3. Startup Diagnostics

The backend exposes non-secret configuration diagnostics via `getGoogleMapsDiagnostics()` (logged at startup and exposed in `GET /api/location/config` without secret values):
- `serverKeyConfigured: boolean`
- `flags`: `{ webEnabled, flutterEnabled, placesEnabled, routesEnabled, ownerDashboardEnabled }`
- `primaryProvider`: `'google_maps' | 'nominatim'`
