import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encodeGeohashPoint, toGeohashPrefix } from '../../shared/serverBundleHelpers.js';
import { syncTenantGeoIndexEntry } from '../geoIndexWriter.js';

function createMockDb(initial: Record<string, Record<string, unknown>> = {}) {
  const docs = new Map<string, Record<string, unknown>>(Object.entries(initial));

  const collection = (_name: string) => ({
    doc: (id: string) => ({ id }),
    where: (field: string, _operator: string, value: unknown) => ({
      get: async () => {
        const entries = [...docs.entries()]
          .filter(([, data]) => data[field] === value)
          .map(([id, data]) => ({
            id,
            ref: { id },
            data: () => data,
          }));
        return { docs: entries, empty: entries.length === 0 };
      },
    }),
  });

  return {
    docs,
    db: {
      collection,
      batch: () => {
        const operations: Array<() => void> = [];
        return {
          delete: (ref: { id: string }) => operations.push(() => { docs.delete(ref.id); }),
          set: (ref: { id: string }, data: Record<string, unknown>, options?: { merge?: boolean }) =>
            operations.push(() => {
              const previous = options?.merge ? (docs.get(ref.id) ?? {}) : {};
              docs.set(ref.id, { ...previous, ...data });
            }),
          commit: async () => {
            operations.forEach((operation) => operation());
          },
        };
      },
    } as any,
  };
}

const fieldValue = { serverTimestamp: () => 'server-time' } as any;

describe('tenant geo-index coordinate synchronization', () => {
  it('moves a kitchen to the new coordinate prefixes even when the stored geohash is stale', async () => {
    const oldPoint = { lat: 17.44, lng: 78.35 };
    const newPoint = { lat: 18.499479642672984, lng: 73.97746415444554 };
    const oldHash = encodeGeohashPoint(oldPoint, 7);
    const newHash = encodeGeohashPoint(newPoint, 7);
    assert.equal(oldHash.ok, true);
    assert.equal(newHash.ok, true);
    if (!oldHash.ok || !newHash.ok) return;

    const oldPrefixes = [6, 5].map((precision) => toGeohashPrefix(oldHash.value, precision)!);
    const initial = Object.fromEntries(
      oldPrefixes.map((prefix) => [
        `${prefix}_inti-bojanam-pune`,
        {
          tenantId: 'inti-bojanam-pune',
          geohashPrefix: prefix,
          geohash: oldHash.value,
          status: 'active',
        },
      ]),
    );
    const { db, docs } = createMockDb(initial);

    await syncTenantGeoIndexEntry(db, fieldValue, 'inti-bojanam-pune', {
      slug: 'inti-bojanam-pune',
      name: 'Inti Bojanam',
      status: 'active',
      storeStatus: 'published',
      location: {
        ...newPoint,
        geohash: oldHash.value, // stale legacy value intentionally retained by old shallow merges
      },
    });

    const expectedPrefixes = [6, 5].map((precision) => toGeohashPrefix(newHash.value, precision)!);
    const expectedIds = expectedPrefixes.map((prefix) => `${prefix}_inti-bojanam-pune`).sort();
    assert.deepEqual([...docs.keys()].sort(), expectedIds);

    for (const id of expectedIds) {
      const entry = docs.get(id)!;
      assert.equal(entry.geohash, newHash.value);
      assert.deepEqual(entry.coordinates, newPoint);
      assert.equal(entry.status, 'active');
    }
  });

  it('removes old geo-index entries when coordinates become invalid', async () => {
    const { db, docs } = createMockDb({
      old_a_inti: { tenantId: 'inti', geohashPrefix: 'old_a', status: 'active' },
      old_b_inti: { tenantId: 'inti', geohashPrefix: 'old_b', status: 'active' },
    });

    await syncTenantGeoIndexEntry(db, fieldValue, 'inti', {
      slug: 'inti',
      name: 'Inti Bojanam',
      status: 'active',
      storeStatus: 'published',
      location: { lat: 0, lng: 0, geohash: 'old-geohash' },
    });

    assert.equal(docs.size, 0);
  });

  it('removes old entries when either coordinate is null rather than coercing null to zero', async () => {
    const { db, docs } = createMockDb({
      old_a_inti: { tenantId: 'inti', geohashPrefix: 'old_a', status: 'active' },
    });

    await syncTenantGeoIndexEntry(db, fieldValue, 'inti', {
      slug: 'inti',
      name: 'Inti Bojanam',
      status: 'active',
      storeStatus: 'published',
      location: { lat: null, lng: 73.97 },
    });

    assert.equal(docs.size, 0);
  });

  it('removes all geo-index entries when a restaurant is no longer consumer-visible', async () => {
    const { db, docs } = createMockDb({
      old_a_inti: { tenantId: 'inti', geohashPrefix: 'old_a', status: 'active' },
    });

    await syncTenantGeoIndexEntry(db, fieldValue, 'inti', {
      slug: 'inti',
      name: 'Inti Bojanam',
      status: 'active',
      storeStatus: 'draft',
      location: { lat: 18.5, lng: 73.97 },
    });

    assert.equal(docs.size, 0);
  });
});
