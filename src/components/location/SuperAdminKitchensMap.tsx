import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, MapPin, Search } from 'lucide-react';
import { isValidKitchenCoord } from './KitchenLocationZoneMap';

interface TenantSummary {
  readonly id?: string;
  readonly slug?: string;
  readonly name?: string;
  readonly location?: {
    readonly lat?: number;
    readonly lng?: number;
    readonly city?: string;
    readonly pincode?: string;
    readonly placeId?: string;
  };
  readonly deliveryConfig?: {
    readonly maxRadius?: number;
    readonly freeRadius?: number;
  };
}

interface SuperAdminKitchensMapProps {
  readonly tenants: readonly TenantSummary[];
}

export function SuperAdminKitchensMap({ tenants }: SuperAdminKitchensMapProps) {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tenants;
    return tenants.filter((t) =>
      `${t.name ?? ''} ${t.slug ?? ''} ${t.location?.city ?? ''} ${t.location?.pincode ?? ''}`
        .toLowerCase()
        .includes(q),
    );
  }, [tenants, query]);

  const verifiedCount = useMemo(
    () => tenants.filter((t) => isValidKitchenCoord(t.location?.lat, t.location?.lng)).length,
    [tenants],
  );
  const invalidCount = tenants.length - verifiedCount;

  return (
    <div className="mb-6 rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <MapPin size={16} className="text-[#FF6B00]" /> Kitchen Location & Delivery Radius Overview
          </h3>
          <p className="text-xs text-white/55">Tenant kitchen coordinates only — private customer addresses are never exposed.</p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-emerald-300">
            <CheckCircle2 size={12} /> {verifiedCount} Verified
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-1 text-amber-300">
            <AlertTriangle size={12} /> {invalidCount} Invalid / Missing
          </span>
        </div>
      </div>

      <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#0a0a0a] px-3 py-2">
        <Search size={14} className="text-white/50" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter kitchens by tenant name, slug, city, or pincode..."
          className="w-full bg-transparent text-xs text-white outline-none placeholder:text-white/40"
        />
      </div>

      <div className="max-h-52 overflow-y-auto divide-y divide-white/5 rounded-lg border border-white/10 bg-[#0a0a0a]">
        {filtered.slice(0, 25).map((t) => {
          const valid = isValidKitchenCoord(t.location?.lat, t.location?.lng);
          return (
            <div key={t.id ?? t.slug ?? t.name} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
              <div className="min-w-0">
                <p className="font-semibold text-white truncate">{t.name || t.slug || 'Unnamed Kitchen'}</p>
                <p className="text-white/50 truncate">
                  {t.location?.city || '—'} {t.location?.pincode ? `· ${t.location.pincode}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <span className="text-white/60">
                  Radius: {t.deliveryConfig?.maxRadius ?? 10} km
                </span>
                <span className={valid ? 'text-emerald-400' : 'text-amber-400'}>
                  {valid ? `${t.location!.lat!.toFixed(4)}, ${t.location!.lng!.toFixed(4)}` : 'Invalid coords'}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
