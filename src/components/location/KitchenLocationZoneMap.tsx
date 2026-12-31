import { useEffect, useRef, useState } from 'react';
import { Loader2, MapPin, Navigation, Search } from 'lucide-react';
import toast from 'react-hot-toast';

interface KitchenLocationZoneMapProps {
  readonly lat: number | null;
  readonly lng: number | null;
  readonly freeRadiusKm: number;
  readonly paidRadiusKm: number;
  readonly maxRadiusKm: number;
  readonly lastUpdatedAt?: string | null;
  readonly onLocationPicked: (next: {
    lat: number;
    lng: number;
    address?: string;
    city?: string;
    state?: string;
    pincode?: string;
    placeId?: string | null;
    updatedAt: string;
  }) => void;
}

interface AutocompleteSuggestion {
  placeId: string;
  fullText: string;
}

interface GoogleMapsApi {
  Map: new (el: HTMLElement, opts: Record<string, unknown>) => {
    panTo: (pos: { lat: number; lng: number }) => void;
    addListener: (ev: string, cb: (e: { latLng?: { lat: () => number; lng: () => number } }) => void) => void;
  };
  Marker: new (opts: Record<string, unknown>) => {
    setPosition: (pos: { lat: number; lng: number }) => void;
    getPosition: () => { lat: () => number; lng: () => number } | null;
    addListener: (ev: string, cb: () => void) => void;
  };
  Circle: new (opts: Record<string, unknown>) => {
    setCenter: (pos: { lat: number; lng: number }) => void;
    setRadius: (r: number) => void;
    setMap: (m: unknown) => void;
  };
}

function getBhojanOsMapsKey(): string {
  return String(import.meta.env.VITE_GOOGLE_MAPS_BHOJANOS_WEB_KEY ?? '').trim();
}

function isOwnerMapsEnabled(): boolean {
  return (
    String(import.meta.env.VITE_GOOGLE_MAPS_OWNER_DASHBOARD_ENABLED ?? '').toLowerCase() === 'true' &&
    getBhojanOsMapsKey().length > 0
  );
}

export function isValidKitchenCoord(lat: number | null | undefined, lng: number | null | undefined): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

export function KitchenLocationZoneMap({
  lat,
  lng,
  freeRadiusKm,
  paidRadiusKm,
  maxRadiusKm,
  lastUpdatedAt,
  onLocationPicked,
}: KitchenLocationZoneMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<ReturnType<GoogleMapsApi['Map']['prototype']['constructor']> | null>(null);
  const markerRef = useRef<InstanceType<GoogleMapsApi['Marker']> | null>(null);
  const circlesRef = useRef<{
    free?: InstanceType<GoogleMapsApi['Circle']>;
    paid?: InstanceType<GoogleMapsApi['Circle']>;
    max?: InstanceType<GoogleMapsApi['Circle']>;
  }>({});
  const onPickedRef = useRef(onLocationPicked);
  onPickedRef.current = onLocationPicked;

  const [searchQuery, setSearchQuery] = useState('');
  const [suggestions, setSuggestions] = useState<AutocompleteSuggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [mapReady, setMapReady] = useState(false);
  const [routePreview, setRoutePreview] = useState<{
    roadDistanceKm: number | null;
    durationMinutes: number | null;
    straightLineDistanceKm: number;
    authoritativeRoad: boolean;
  } | null>(null);
  const sessionTokenRef = useRef(`owner-${Date.now()}`);

  const validCenter = isValidKitchenCoord(lat, lng)
    ? { lat: lat!, lng: lng! }
    : { lat: 18.5204, lng: 73.8567 };

  const reverseAndCommit = async (nextLat: number, nextLng: number) => {
    const now = new Date().toISOString();
    try {
      const res = await fetch(`/api/location/reverse?lat=${nextLat}&lng=${nextLng}`);
      const json = (await res.json()) as {
        ok?: boolean;
        value?: {
          normalized?: {
            placeId?: string | null;
            formattedAddress?: string;
            addressComponents?: { city?: string; state?: string; pincode?: string };
          };
          text?: { formatted?: string; city?: string; state?: string; pincode?: string };
        };
      };
      const norm = json.value?.normalized;
      const text = json.value?.text;
      onPickedRef.current({
        lat: nextLat,
        lng: nextLng,
        address: norm?.formattedAddress || text?.formatted,
        city: norm?.addressComponents?.city || text?.city,
        state: norm?.addressComponents?.state || text?.state,
        pincode: norm?.addressComponents?.pincode || text?.pincode,
        placeId: norm?.placeId ?? null,
        updatedAt: now,
      });
    } catch {
      onPickedRef.current({ lat: nextLat, lng: nextLng, updatedAt: now });
    }
  };

  useEffect(() => {
    if (!isOwnerMapsEnabled()) return;
    let cancelled = false;

    const init = () => {
      if (cancelled) return;
      const maps = (window as unknown as { google?: { maps?: GoogleMapsApi } }).google?.maps;
      if (!maps || !containerRef.current) return;

      const map = new maps.Map(containerRef.current, {
        center: validCenter,
        zoom: 13,
        disableDefaultUI: true,
        zoomControl: true,
      });
      const marker = new maps.Marker({
        position: validCenter,
        map,
        draggable: true,
        title: 'Kitchen Location',
      });

      const freeCircle = new maps.Circle({
        map,
        center: validCenter,
        radius: Math.max(0, freeRadiusKm) * 1000,
        strokeColor: '#22c55e',
        strokeOpacity: 0.8,
        strokeWeight: 1.5,
        fillColor: '#22c55e',
        fillOpacity: 0.1,
      });
      const paidCircle = new maps.Circle({
        map,
        center: validCenter,
        radius: Math.max(0, paidRadiusKm) * 1000,
        strokeColor: '#FF6B00',
        strokeOpacity: 0.8,
        strokeWeight: 1.5,
        fillColor: '#FF6B00',
        fillOpacity: 0.06,
      });
      const maxCircle = new maps.Circle({
        map,
        center: validCenter,
        radius: Math.max(0, maxRadiusKm) * 1000,
        strokeColor: '#ef4444',
        strokeOpacity: 0.8,
        strokeWeight: 1.5,
        fillColor: '#ef4444',
        fillOpacity: 0.04,
      });

      marker.addListener('dragend', () => {
        const pos = marker.getPosition();
        if (pos) void reverseAndCommit(pos.lat(), pos.lng());
      });
      map.addListener('click', (e) => {
        if (e.latLng) {
          const pos = { lat: e.latLng.lat(), lng: e.latLng.lng() };
          marker.setPosition(pos);
          void reverseAndCommit(pos.lat, pos.lng);
        }
      });

      mapRef.current = map as unknown as ReturnType<GoogleMapsApi['Map']['prototype']['constructor']>;
      markerRef.current = marker;
      circlesRef.current = { free: freeCircle, paid: paidCircle, max: maxCircle };
      setMapReady(true);
    };

    const existing = document.querySelector<HTMLScriptElement>('script[data-gmaps-sdk="bhojanos"]');
    if ((window as unknown as { google?: { maps?: GoogleMapsApi } }).google?.maps) {
      init();
    } else if (!existing) {
      const script = document.createElement('script');
      script.dataset.gmapsSdk = 'bhojanos';
      script.async = true;
      script.defer = true;
      script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(getBhojanOsMapsKey())}&v=weekly`;
      script.onload = init;
      document.head.appendChild(script);
    } else {
      existing.addEventListener('load', init, { once: true });
    }

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isValidKitchenCoord(lat, lng)) return;
    const pos = { lat: lat!, lng: lng! };
    markerRef.current?.setPosition(pos);
    (mapRef.current as unknown as { panTo?: (p: { lat: number; lng: number }) => void })?.panTo?.(pos);
    circlesRef.current.free?.setCenter(pos);
    circlesRef.current.paid?.setCenter(pos);
    circlesRef.current.max?.setCenter(pos);
  }, [lat, lng]);

  useEffect(() => {
    circlesRef.current.free?.setRadius(Math.max(0, freeRadiusKm) * 1000);
    circlesRef.current.paid?.setRadius(Math.max(0, paidRadiusKm) * 1000);
    circlesRef.current.max?.setRadius(Math.max(0, maxRadiusKm) * 1000);
  }, [freeRadiusKm, paidRadiusKm, maxRadiusKm]);

  const handleSearch = async (query: string) => {
    setSearchQuery(query);
    if (query.trim().length < 3) {
      setSuggestions([]);
      return;
    }
    setSearching(true);
    try {
      const res = await fetch(
        `/api/location/autocomplete?q=${encodeURIComponent(query.trim())}&sessionToken=${encodeURIComponent(sessionTokenRef.current)}`,
      );
      const json = (await res.json()) as {
        ok?: boolean;
        value?: { predictions?: AutocompleteSuggestion[] };
      };
      setSuggestions(json.value?.predictions ?? []);
    } catch {
      setSuggestions([]);
    } finally {
      setSearching(false);
    }
  };

  const handleSelectSuggestion = async (s: AutocompleteSuggestion) => {
    setSuggestions([]);
    setSearchQuery(s.fullText);
    try {
      if (s.placeId.startsWith('nominatim:')) {
        const [plat, plng] = s.placeId.replace('nominatim:', '').split(',').map(Number);
        if (isValidKitchenCoord(plat, plng)) {
          await reverseAndCommit(plat, plng);
          return;
        }
      }
      const res = await fetch(
        `/api/location/place-details?placeId=${encodeURIComponent(s.placeId)}&sessionToken=${encodeURIComponent(sessionTokenRef.current)}`,
      );
      const json = (await res.json()) as {
        ok?: boolean;
        value?: {
          placeId?: string;
          formattedAddress?: string;
          coordinates?: { lat: number; lng: number };
          addressComponents?: { city?: string; state?: string; pincode?: string };
        };
      };
      sessionTokenRef.current = `owner-${Date.now()}`;
      const d = json.value;
      if (d?.coordinates && isValidKitchenCoord(d.coordinates.lat, d.coordinates.lng)) {
        onLocationPicked({
          lat: d.coordinates.lat,
          lng: d.coordinates.lng,
          address: d.formattedAddress,
          city: d.addressComponents?.city,
          state: d.addressComponents?.state,
          pincode: d.addressComponents?.pincode,
          placeId: d.placeId ?? s.placeId,
          updatedAt: new Date().toISOString(),
        });
        toast.success('Kitchen coordinates updated from Google Places');
      }
    } catch {
      toast.error('Could not fetch place details');
    }
  };

  const handlePreviewRoute = async () => {
    if (!isValidKitchenCoord(lat, lng)) {
      toast.error('Set valid kitchen coordinates first');
      return;
    }
    try {
      const res = await fetch('/api/location/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          origin: { lat, lng },
          destination: { lat: lat! + 0.02, lng: lng! + 0.02 },
          travelMode: 'TWO_WHEELER',
          trafficAware: true,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; value?: typeof routePreview };
      if (json.ok && json.value) setRoutePreview(json.value);
    } catch {
      toast.error('Route preview failed');
    }
  };

  return (
    <div className="mt-6 space-y-4 rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-bold text-white flex items-center gap-2">
            <MapPin size={16} className="text-[#FF6B00]" /> Kitchen Pin & Delivery Zone Map
          </h4>
          {lastUpdatedAt ? (
            <p className="text-[11px] text-white/50">Last verified: {new Date(lastUpdatedAt).toLocaleString()}</p>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => void handlePreviewRoute()}
          className="px-3 py-1.5 rounded-lg border border-white/15 bg-white/5 text-xs font-semibold text-white/80 hover:bg-white/10 flex items-center gap-1.5"
        >
          <Navigation size={13} /> Test Route Estimate
        </button>
      </div>

      <div className="relative">
        <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#0a0a0a] px-3 py-2">
          <Search size={15} className="text-white/50" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => void handleSearch(e.target.value)}
            placeholder="Search building, street, or locality to pin kitchen..."
            className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
          />
          {searching ? <Loader2 size={14} className="animate-spin text-[#FF6B00]" /> : null}
        </div>
        {suggestions.length > 0 ? (
          <div className="mt-1 max-h-48 overflow-y-auto rounded-lg border border-white/10 bg-[#141414] divide-y divide-white/5">
            {suggestions.map((s) => (
              <button
                key={s.placeId}
                type="button"
                onClick={() => void handleSelectSuggestion(s)}
                className="w-full px-3 py-2 text-left text-xs text-white/85 hover:bg-white/10"
              >
                {s.fullText}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="relative h-56 w-full overflow-hidden rounded-xl border border-white/10 bg-[#0a0a0a]">
        <div ref={containerRef} className="h-full w-full" />
        {!mapReady ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-center px-4">
            <MapPin size={24} className="text-[#FF6B00]" />
            <p className="text-xs text-white/65">
              {isValidKitchenCoord(lat, lng)
                ? `Pinned at ${lat!.toFixed(5)}, ${lng!.toFixed(5)} · Zones: ${freeRadiusKm}km free / ${paidRadiusKm}km base / ${maxRadiusKm}km max`
                : 'No valid coordinates pinned yet — search above or use Auto-Detect.'}
            </p>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-3 text-[11px] text-white/60">
        <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-green-500" /> Free ({freeRadiusKm} km)</span>
        <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[#FF6B00]" /> Base ({paidRadiusKm} km)</span>
        <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-red-500" /> Max ({maxRadiusKm} km)</span>
        {routePreview ? (
          <span className="ml-auto text-[#FF8A2B]">
            {routePreview.authoritativeRoad && routePreview.roadDistanceKm != null
              ? `2-wheeler route: ${routePreview.roadDistanceKm} km (${routePreview.durationMinutes} min)`
              : `Haversine fallback: ${routePreview.straightLineDistanceKm} km`}
          </span>
        ) : null}
      </div>
    </div>
  );
}
