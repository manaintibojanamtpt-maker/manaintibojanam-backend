/**
 * Timestamp Normalization Utilities
 *
 * Safely normalizes heterogeneous Firestore timestamp representations
 * (Firestore Timestamp, { seconds, nanoseconds }, { _seconds, _nanoseconds },
 * Date, ISO 8601 strings, and numeric epoch milliseconds) into a consistent
 * sortable numeric millisecond value without mutating stored data.
 */

export function normalizeTimestampToMillis(value: unknown): number {
  if (value === null || value === undefined || value === '') {
    return 0;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : 0;
  }

  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.toDate === 'function') {
      try {
        const d = (obj as { toDate: () => Date }).toDate();
        if (d instanceof Date) {
          const ms = d.getTime();
          return Number.isFinite(ms) ? ms : 0;
        }
      } catch {
        return 0;
      }
    }

    const rawSeconds =
      typeof obj.seconds === 'number'
        ? obj.seconds
        : typeof obj._seconds === 'number'
          ? obj._seconds
          : undefined;
    if (rawSeconds !== undefined && Number.isFinite(rawSeconds)) {
      const rawNanos =
        typeof obj.nanoseconds === 'number'
          ? obj.nanoseconds
          : typeof obj._nanoseconds === 'number'
            ? obj._nanoseconds
            : 0;
      const nanosMs = Number.isFinite(rawNanos) ? Math.floor(rawNanos / 1_000_000) : 0;
      return rawSeconds * 1000 + nanosMs;
    }
  }

  return 0;
}

export function compareTimestampsDesc(a: unknown, b: unknown): number {
  return normalizeTimestampToMillis(b) - normalizeTimestampToMillis(a);
}
