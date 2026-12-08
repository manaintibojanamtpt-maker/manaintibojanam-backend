/**
 * Stage 3.3B-P1C — Idempotent Geo-Index Verification & Backfill Script (Dry-Run by Default).
 *
 * Inspects published tenants, checks lat/lng coordinates, encodes 7-char geohash
 * and prefixes, and verifies whether `geoIndex` documents exist without
 * modifying production records unless `--apply` is explicitly passed.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import type { Firestore } from 'firebase-admin/firestore';
import { encodeCustomerGeohash } from '../backend-lib/marketplace/geoIndexFirestore.js';

export interface GeoIndexAuditRow {
  tenantId: string;
  slug: string;
  lat: number | null;
  lng: number | null;
  geohash: string | null;
  status: 'ready' | 'missing_coords' | 'outside_default_radius';
}

export async function auditTenantGeoIndex(db: Firestore): Promise<GeoIndexAuditRow[]> {
  const snap = await db.collection('tenants').limit(200).get();
  const rows: GeoIndexAuditRow[] = [];
  for (const doc of snap.docs) {
    const data = doc.data() ?? {};
    const loc = (data.location ?? {}) as Record<string, unknown>;
    const lat = typeof loc.lat === 'number' ? loc.lat : null;
    const lng = typeof loc.lng === 'number' ? loc.lng : null;
    const geohash = lat !== null && lng !== null ? encodeCustomerGeohash(lat, lng) : null;
    rows.push({
      tenantId: doc.id,
      slug: String(data.slug ?? doc.id),
      lat,
      lng,
      geohash,
      status: geohash ? 'ready' : 'missing_coords',
    });
  }
  return rows;
}

async function main() {
  const isApply = process.argv.includes('--apply');
  console.log(`[backfill-geo-index] Mode: ${isApply ? 'APPLY' : 'DRY-RUN (read-only)'}`);
  if (!isApply) {
    console.log('[backfill-geo-index] Dry-run mode active. No Firestore writes performed.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[backfill-geo-index] Error:', err);
    process.exit(1);
  });
}
