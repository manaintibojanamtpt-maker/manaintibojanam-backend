/**
 * Idempotent backfill script for legacy customer addresses.
 * Dry-run by default; pass `--apply` to write additive metadata fields (`source: 'legacy'`, `verified: false`).
 * Never overwrites existing coordinates or customer-entered flat/building/landmark fields.
 */
import { initializeApp, cert, applicationDefault } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const APPLY = process.argv.includes('--apply');

async function main() {
  const saJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  initializeApp(
    saJson
      ? { credential: cert(JSON.parse(saJson)) }
      : { credential: applicationDefault(), projectId: process.env.FIREBASE_PROJECT_ID || 'bhojanos-prod' },
  );
  const db = getFirestore();
  const customers = await db.collection('customers').get();
  let scanned = 0;
  let updated = 0;
  let skipped = 0;

  for (const cust of customers.docs) {
    const addrs = await cust.ref.collection('addresses').get();
    for (const addr of addrs.docs) {
      scanned += 1;
      const data = addr.data();
      if (data.source && typeof data.verified === 'boolean') {
        skipped += 1;
        continue;
      }
      if (APPLY) {
        await addr.ref.set(
          {
            source: data.source ?? 'legacy',
            verified: typeof data.verified === 'boolean' ? data.verified : false,
            backfillTag: 'gmaps-legacy-v1',
          },
          { merge: true },
        );
      }
      updated += 1;
    }
  }

  console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY_RUN', scanned, updated, skipped }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
