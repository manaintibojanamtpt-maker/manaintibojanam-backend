# Google Maps Platform Deployment & Release Guide

> **Policy:** Do NOT deploy to live production without explicit release approval.

---

## 1. Branches & Worktrees

| Component | Repository | Feature Branch | Base Commit |
|---|---|---|---|
| Shared Backend + Owner/Super Admin | `manaintibojanamtpt-maker/manaintibojanam-backend` | `feat/google-maps-platform-integration` | `42bd7e1f` |
| OrderBhojan Customer Web / PWA | `manaintibojanamtpt-maker/orderbhojan` | `feat/google-maps-web-integration` | `db34bea` |
| OrderBhojan Flutter Android / iOS | `manaintibojanamtpt-maker/orderbhojan` | `feat/google-maps-flutter-integration` | `c15b4f2` |

---

## 2. Environment Variables by Target

### A. Render Backend (`manaintibojanam-backend`)
Set in Render Dashboard → Environment:
- `GMAPS_SERVER_API_KEY=<GMAPS_SERVER>`
- `GOOGLE_PLACES_ENABLED=true` (when ready for Places Autocomplete & Details)
- `GOOGLE_ROUTES_ENABLED=true` (when ready for Routes API v2)

### B. OrderBhojan Customer Web (`orderbhojan`)
Set in build environment:
- `VITE_GOOGLE_MAPS_WEB_ENABLED=true`
- `VITE_GOOGLE_MAPS_WEB_KEY=<GMAPS_ORDERBHOJAN_WEB>`

### C. BhojanOS Owner Dashboard & Super Admin (`manaintibojanam-backend`)
Set in Vercel / Firebase Hosting build environment:
- `VITE_GOOGLE_MAPS_OWNER_DASHBOARD_ENABLED=true`
- `VITE_GOOGLE_MAPS_BHOJANOS_WEB_KEY=<GMAPS_BHOJANOS_WEB>`

### D. OrderBhojan Flutter Android (`flutter_app`)
1. Add `MAPS_API_KEY=<GMAPS_ORDERBHOJAN_ANDROID>` to untracked `flutter_app/android/local.properties` (or CI env `GMAPS_ORDERBHOJAN_ANDROID`).
2. Build with `--dart-define=GOOGLE_MAPS_FLUTTER_ENABLED=true`:
   ```bash
   flutter build apk --release --dart-define=GOOGLE_MAPS_FLUTTER_ENABLED=true
   ```

---

## 3. Production Readiness Checklist

- [ ] Enable Maps JS API, Places API (New), Geocoding API, Routes API, Maps SDK for Android/iOS in `bhojanos-prod`.
- [ ] Configure daily & per-minute API quotas + Billing alerts (25%, 50%, 80%, 100%).
- [ ] Restrict `GMAPS_ORDERBHOJAN_WEB` and `GMAPS_BHOJANOS_WEB` by HTTP referrers.
- [ ] Restrict `GMAPS_ORDERBHOJAN_ANDROID` by `com.bhojanos.customer` + debug/release SHA-1.
- [ ] Configure `GMAPS_SERVER` in Render Environment Variables.
- [ ] Run `node scripts/location/backfill-legacy-addresses.mjs` (dry-run first, then `--apply` if approved).
- [ ] Verify `/api/location/config` and `/api/location/usage` in staging before production rollout.
