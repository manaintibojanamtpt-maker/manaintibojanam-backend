import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Crown,
  Link2,
  Mail,
  Phone,
  RefreshCw,
  Search,
  ShieldAlert,
  User,
  Users,
  X,
} from 'lucide-react';
import {
  fetchOwnerRegistry,
  type OwnerRegistryEntry,
  type OwnerRegistryPayload,
  type RelationshipIssueCode,
} from '../../services/api';

const PAGE_SIZE = 10;

const ISSUE_LABELS: Record<RelationshipIssueCode, string> = {
  MISSING_OWNER_PROFILE: 'Missing Owner Profile',
  ORPHANED_TENANT_REFERENCE: 'Orphaned Tenant Reference',
  TENANT_MISSING_OWNER_REF: 'Tenant Missing Owner Ref',
  OWNER_MISSING_TENANT_REF: 'Owner Missing Tenant Ref',
  OWNER_REFERENCE_MISMATCH: 'Owner Reference Mismatch',
  TENANT_SLUG_ID_MISMATCH: 'Slug / Canonical ID Mismatch',
};

function formatDateDisplay(iso: string | null): string {
  if (!iso) return 'Not recorded';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return 'Not recorded';
  return new Date(parsed).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function deriveKycBucket(entry: OwnerRegistryEntry): string {
  const t = entry.tenant;
  if (!t) return 'none';
  if (t.kycVerificationLevel === 2 || t.kycStatus === 'verified') return 'verified';
  if (t.kycStatus === 'pending_verification' || t.kycVerificationLevel === 1) return 'pending_verification';
  return 'unverified';
}

export const OwnerTenantRegistryPanel: React.FC = () => {
  const [data, setData] = useState<OwnerRegistryPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<{ message: string; status?: number } | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [dateFilter, setDateFilter] = useState<'all' | '7d' | '30d' | '90d'>('all');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [tenantStatusFilter, setTenantStatusFilter] = useState<string>('all');
  const [subStatusFilter, setSubStatusFilter] = useState<string>('all');
  const [kycFilter, setKycFilter] = useState<string>('all');
  const [consistencyFilter, setConsistencyFilter] = useState<'all' | 'consistent' | 'inconsistent'>('all');
  const [page, setPage] = useState(1);

  const [detailModal, setDetailModal] = useState<{
    mode: 'owner' | 'tenant' | 'relationship';
    entry: OwnerRegistryEntry;
  } | null>(null);

  const loadRegistry = async (opts?: { silent?: boolean; forceRefreshToken?: boolean }) => {
    if (!opts?.silent && !data) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }
    setError(null);
    try {
      const payload = await fetchOwnerRegistry({ forceRefreshToken: opts?.forceRefreshToken });
      setData(payload);
    } catch (err: unknown) {
      const e = err as { message?: string; status?: number };
      setError({
        message: e?.message || 'Failed to load owner & tenant registry.',
        status: e?.status,
      });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void loadRegistry();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const entries = useMemo(() => data?.entries ?? [], [data]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const now = Date.now();
    const windowMs =
      dateFilter === '7d'
        ? 7 * 86_400_000
        : dateFilter === '30d'
          ? 30 * 86_400_000
          : dateFilter === '90d'
            ? 90 * 86_400_000
            : null;

    return entries.filter((entry) => {
      if (q) {
        const hay = [
          entry.owner?.name,
          entry.owner?.email,
          entry.owner?.uid,
          entry.owner?.referralCode,
          entry.tenant?.name,
          entry.tenant?.canonicalTenantId,
          entry.tenant?.slug,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }

      if (windowMs !== null) {
        const refMs = Math.max(entry.tenant?.createdAtMs ?? 0, entry.owner?.createdAtMs ?? 0);
        if (refMs <= 0 || now - refMs > windowMs) return false;
      }

      if (roleFilter !== 'all') {
        if (roleFilter === 'missing') {
          if (entry.owner !== null) return false;
        } else if ((entry.owner?.role ?? '') !== roleFilter) {
          return false;
        }
      }

      if (tenantStatusFilter !== 'all') {
        if (tenantStatusFilter === 'missing') {
          if (entry.tenant !== null) return false;
        } else if ((entry.tenant?.status ?? '') !== tenantStatusFilter) {
          return false;
        }
      }

      if (subStatusFilter !== 'all') {
        if (subStatusFilter === 'none') {
          if (entry.tenant?.subscriptionStatus) return false;
        } else if ((entry.tenant?.subscriptionStatus ?? '') !== subStatusFilter) {
          return false;
        }
      }

      if (kycFilter !== 'all') {
        if (deriveKycBucket(entry) !== kycFilter) return false;
      }

      if (consistencyFilter === 'consistent' && !entry.relationship.isConsistent) return false;
      if (consistencyFilter === 'inconsistent' && entry.relationship.isConsistent) return false;

      return true;
    });
  }, [
    entries,
    searchQuery,
    dateFilter,
    roleFilter,
    tenantStatusFilter,
    subStatusFilter,
    kycFilter,
    consistencyFilter,
  ]);

  useEffect(() => {
    setPage(1);
  }, [searchQuery, dateFilter, roleFilter, tenantStatusFilter, subStatusFilter, kycFilter, consistencyFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedEntries = useMemo(
    () => filteredEntries.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredEntries, safePage],
  );

  const ownerLinkedTenants = useMemo(() => {
    if (!detailModal?.entry.owner) return [];
    const uid = detailModal.entry.owner.uid;
    return entries.filter((e) => e.owner?.uid === uid && e.tenant !== null);
  }, [detailModal, entries]);

  const summary = data?.summary ?? {
    totalOwners: 0,
    totalTenants: 0,
    totalLinkedTenants: 0,
    activeTenants: 0,
    trialingSubscriptions: 0,
    pendingKyc: 0,
    relationshipInconsistencies: 0,
  };

  if (loading && !data) {
    return (
      <div className="flex flex-col items-center justify-center py-20 space-y-4">
        <div className="w-8 h-8 border-2 border-white/10 border-t-orange-500 rounded-full animate-spin" />
        <p className="text-xs text-gray-400 font-medium">Loading Owner & Tenant Registry...</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row gap-4 justify-between items-start sm:items-end">
        <div>
          <h2 className="text-2xl sm:text-3xl font-black text-white tracking-tight">Owners & Tenants</h2>
          <p className="text-sm text-gray-400 mt-1 font-medium">
            Read-only registry reconciling registered owner profiles with canonical tenant records.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadRegistry({ silent: true, forceRefreshToken: true })}
          disabled={refreshing}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-white transition-all disabled:opacity-50"
        >
          <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
          {refreshing ? 'Syncing...' : 'Refresh Registry'}
        </button>
      </div>

      {/* Stale data indicator */}
      {data?.stale && (
        <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs font-medium">
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} className="shrink-0 text-amber-400" />
            <span>
              Showing cached registry snapshot (Firestore quota backoff active). Last synced:{' '}
              {formatDateDisplay(data.syncedAt)}.
            </span>
          </div>
          <button
            type="button"
            onClick={() => void loadRegistry({ silent: true })}
            className="px-3 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 font-bold text-amber-100"
          >
            Retry
          </button>
        </div>
      )}

      {/* Error banner */}
      {error && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-5 py-4 rounded-2xl bg-red-500/10 border border-red-500/30 text-red-200 text-xs">
          <div className="flex items-center gap-2.5">
            <ShieldAlert size={18} className="shrink-0 text-red-400" />
            <div>
              <p className="font-bold text-red-100">
                {error.status === 401
                  ? 'Authentication required (401)'
                  : error.status === 403
                    ? 'Super Admin permission required (403)'
                    : error.status === 503
                      ? 'Firestore temporarily unavailable (503)'
                      : 'Registry fetch failed'}
              </p>
              <p className="text-red-300/90 mt-0.5">{error.message}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadRegistry({ forceRefreshToken: error.status === 401 })}
            className="px-4 py-2 rounded-xl bg-red-500/20 hover:bg-red-500/30 font-bold text-white shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Summary metrics */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: 'Total Owners', value: summary.totalOwners, icon: Users, accent: 'text-white' },
          { label: 'Linked Tenants', value: summary.totalLinkedTenants, icon: Link2, accent: 'text-sky-400' },
          { label: 'Active Tenants', value: summary.activeTenants, icon: CheckCircle2, accent: 'text-emerald-400' },
          { label: 'Trialing Subs', value: summary.trialingSubscriptions, icon: Clock, accent: 'text-amber-400' },
          { label: 'Pending KYC', value: summary.pendingKyc, icon: ShieldAlert, accent: 'text-orange-400' },
          {
            label: 'Inconsistencies',
            value: summary.relationshipInconsistencies,
            icon: AlertTriangle,
            accent: summary.relationshipInconsistencies > 0 ? 'text-red-400' : 'text-emerald-400',
          },
        ].map((card) => (
          <div
            key={card.label}
            className="bg-[#151515] border border-white/5 rounded-2xl p-4 flex flex-col justify-between gap-2"
          >
            <div className="flex items-center justify-between text-gray-400">
              <span className="text-[10px] font-bold uppercase tracking-wider">{card.label}</span>
              <card.icon size={15} className={card.accent} />
            </div>
            <div className={`text-2xl font-black ${card.accent}`}>{card.value}</div>
          </div>
        ))}
      </div>

      {/* Search & Filters */}
      <div className="bg-[#151515] border border-white/5 rounded-3xl p-4 sm:p-5 space-y-3">
        <div className="relative">
          <Search size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search owner name, email, Firebase UID, restaurant name, tenant ID, slug, or referral code..."
            className="w-full pl-11 pr-4 py-3 rounded-xl bg-black/50 border border-white/10 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-orange-500/60"
          />
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
          <select
            aria-label="Filter by registration date"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value as 'all' | '7d' | '30d' | '90d')}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="all">All Dates</option>
            <option value="7d">Last 7 Days</option>
            <option value="30d">Last 30 Days</option>
            <option value="90d">Last 90 Days</option>
          </select>

          <select
            aria-label="Filter by owner role"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="all">All Roles</option>
            <option value="owner">Owner</option>
            <option value="admin">Admin</option>
            <option value="superadmin">Superadmin</option>
            <option value="missing">Missing Owner</option>
          </select>

          <select
            aria-label="Filter by tenant status"
            value={tenantStatusFilter}
            onChange={(e) => setTenantStatusFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="all">All Tenant Status</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
            <option value="pending">Pending</option>
            <option value="missing">Missing Tenant</option>
          </select>

          <select
            aria-label="Filter by subscription status"
            value={subStatusFilter}
            onChange={(e) => setSubStatusFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="all">All Subscriptions</option>
            <option value="active">Active</option>
            <option value="trialing">Trialing</option>
            <option value="cancelled">Cancelled</option>
            <option value="none">No Subscription</option>
          </select>

          <select
            aria-label="Filter by KYC status"
            value={kycFilter}
            onChange={(e) => setKycFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="all">All KYC Status</option>
            <option value="verified">Verified</option>
            <option value="pending_verification">Pending Review</option>
            <option value="unverified">Unverified</option>
          </select>

          <select
            aria-label="Filter by relationship consistency"
            value={consistencyFilter}
            onChange={(e) => setConsistencyFilter(e.target.value as 'all' | 'consistent' | 'inconsistent')}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="all">All Relationships</option>
            <option value="consistent">Consistent Only</option>
            <option value="inconsistent">Inconsistent Only</option>
          </select>
        </div>
      </div>

      {/* Empty state */}
      {filteredEntries.length === 0 ? (
        <div className="bg-[#151515] border border-white/5 rounded-3xl p-12 text-center space-y-2">
          <Building2 size={28} className="mx-auto text-gray-500" />
          <p className="text-sm font-bold text-white">No matching owner or tenant records</p>
          <p className="text-xs text-gray-400">Adjust your search or filter criteria, or refresh the registry.</p>
        </div>
      ) : (
        <>
          {/* Desktop Table */}
          <div className="hidden lg:block bg-[#151515] border border-white/5 rounded-3xl overflow-hidden shadow-xl">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-white/5 text-[10px] font-bold uppercase tracking-wider text-gray-400 bg-black/30">
                    <th className="py-3.5 px-4">Owner</th>
                    <th className="py-3.5 px-4">Email</th>
                    <th className="py-3.5 px-4">Restaurant</th>
                    <th className="py-3.5 px-4">Tenant ID</th>
                    <th className="py-3.5 px-4">Plan</th>
                    <th className="py-3.5 px-4">Subscription</th>
                    <th className="py-3.5 px-4">KYC</th>
                    <th className="py-3.5 px-4">Registered</th>
                    <th className="py-3.5 px-4">Relationship</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 text-xs">
                  {pagedEntries.map((entry) => {
                    const kycBucket = deriveKycBucket(entry);
                    return (
                      <tr key={entry.entryId} className="hover:bg-white/[0.02] transition-colors">
                        <td className="py-3.5 px-4">
                          <button
                            type="button"
                            onClick={() => setDetailModal({ mode: 'owner', entry })}
                            className="text-left font-bold text-white hover:text-orange-400 transition-colors"
                          >
                            {entry.owner?.name ?? 'Missing Owner Profile'}
                          </button>
                          {entry.owner?.referralCode && (
                            <div className="text-[10px] text-gray-500 font-mono mt-0.5">
                              Ref: {entry.owner.referralCode}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-gray-300">{entry.owner?.email ?? '—'}</td>
                        <td className="py-3.5 px-4">
                          <button
                            type="button"
                            onClick={() => setDetailModal({ mode: 'tenant', entry })}
                            className="text-left font-semibold text-gray-100 hover:text-orange-400 transition-colors"
                          >
                            {entry.tenant?.name ?? 'No Tenant Linked'}
                          </button>
                        </td>
                        <td className="py-3.5 px-4 font-mono text-[11px] text-gray-400">
                          {entry.tenant?.canonicalTenantId ?? '—'}
                        </td>
                        <td className="py-3.5 px-4 capitalize text-gray-200">
                          {entry.tenant?.subscriptionPlan ?? '—'}
                        </td>
                        <td className="py-3.5 px-4">
                          <span
                            className={`inline-flex px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                              entry.tenant?.subscriptionStatus === 'active'
                                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                : entry.tenant?.subscriptionStatus === 'trialing'
                                  ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                  : 'bg-white/5 text-gray-400 border border-white/10'
                            }`}
                          >
                            {entry.tenant?.subscriptionStatus ?? 'none'}
                          </span>
                        </td>
                        <td className="py-3.5 px-4">
                          <span
                            className={`inline-flex px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                              kycBucket === 'verified'
                                ? 'bg-emerald-500/15 text-emerald-300'
                                : kycBucket === 'pending_verification'
                                  ? 'bg-amber-500/15 text-amber-300'
                                  : 'bg-white/5 text-gray-400'
                            }`}
                          >
                            {kycBucket === 'pending_verification' ? 'pending' : kycBucket}
                          </span>
                        </td>
                        <td className="py-3.5 px-4 text-gray-300">
                          {formatDateDisplay(entry.tenant?.createdAt ?? entry.owner?.createdAt ?? null)}
                        </td>
                        <td className="py-3.5 px-4">
                          <button
                            type="button"
                            onClick={() => setDetailModal({ mode: 'relationship', entry })}
                            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold uppercase border ${
                              entry.relationship.isConsistent
                                ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                                : 'bg-red-500/10 text-red-300 border-red-500/30'
                            }`}
                          >
                            {entry.relationship.isConsistent ? 'Consistent' : `${entry.relationship.issues.length} Issue(s)`}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile / Tablet Cards */}
          <div className="lg:hidden space-y-3">
            {pagedEntries.map((entry) => (
              <div
                key={entry.entryId}
                className="bg-[#151515] border border-white/5 rounded-2xl p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <button
                      type="button"
                      onClick={() => setDetailModal({ mode: 'owner', entry })}
                      className="text-sm font-bold text-white hover:text-orange-400 text-left"
                    >
                      {entry.owner?.name ?? 'Missing Owner Profile'}
                    </button>
                    <p className="text-xs text-gray-400">{entry.owner?.email ?? '—'}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDetailModal({ mode: 'relationship', entry })}
                    className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                      entry.relationship.isConsistent
                        ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                        : 'bg-red-500/10 text-red-300 border-red-500/30'
                    }`}
                  >
                    {entry.relationship.isConsistent ? 'Consistent' : 'Mismatch'}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs text-gray-300">
                  <button
                    type="button"
                    onClick={() => setDetailModal({ mode: 'tenant', entry })}
                    className="font-semibold text-orange-300 hover:underline"
                  >
                    {entry.tenant?.name ?? 'No Tenant'} ({entry.tenant?.canonicalTenantId ?? '—'})
                  </button>
                  <span className="text-gray-600">•</span>
                  <span className="capitalize">{entry.tenant?.subscriptionPlan ?? '—'}</span>
                  <span className="text-gray-600">•</span>
                  <span>{formatDateDisplay(entry.tenant?.createdAt ?? entry.owner?.createdAt ?? null)}</span>
                </div>
              </div>
            ))}
          </div>

          {/* Pagination */}
          <div className="flex items-center justify-between text-xs text-gray-400 px-1">
            <span>
              Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, filteredEntries.length)} of{' '}
              {filteredEntries.length} records
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="p-2 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-30 text-white"
                aria-label="Previous page"
              >
                <ChevronLeft size={14} />
              </button>
              <span className="font-bold text-white">
                Page {safePage} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="p-2 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-30 text-white"
                aria-label="Next page"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        </>
      )}

      {/* Detail Modal */}
      {detailModal && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setDetailModal(null)}
        >
          <div
            className="w-full max-w-2xl bg-[#151515] border border-white/10 rounded-3xl p-6 space-y-5 max-h-[85vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <span className="text-[10px] font-bold uppercase tracking-widest text-orange-400">
                  {detailModal.mode === 'owner'
                    ? 'Owner Profile Details'
                    : detailModal.mode === 'tenant'
                      ? 'Tenant Record Details'
                      : 'Owner-to-Tenant Relationship Audit'}
                </span>
                <h3 className="text-xl font-black text-white mt-1">
                  {detailModal.mode === 'owner'
                    ? detailModal.entry.owner?.name ?? 'Missing Owner Profile'
                    : detailModal.entry.tenant?.name ?? detailModal.entry.owner?.name ?? 'Registry Entry'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setDetailModal(null)}
                className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-gray-400 hover:text-white"
                aria-label="Close detail dialog"
              >
                <X size={16} />
              </button>
            </div>

            {/* Owner Section */}
            <div className="bg-black/40 border border-white/5 rounded-2xl p-4 space-y-2 text-xs">
              <div className="flex items-center gap-2 font-bold text-gray-200">
                <User size={14} className="text-orange-400" /> Owner Profile (`users/{detailModal.entry.owner?.profileDocId ?? 'missing'}`)
              </div>
              {detailModal.entry.owner ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-gray-300 pt-1">
                  <div><span className="text-gray-500">UID:</span> <span className="font-mono">{detailModal.entry.owner.uid}</span></div>
                  <div><span className="text-gray-500">Role:</span> {detailModal.entry.owner.role ?? '—'}</div>
                  <div className="flex items-center gap-1"><Mail size={12} className="text-gray-500" /> {detailModal.entry.owner.email ?? '—'}</div>
                  <div className="flex items-center gap-1"><Phone size={12} className="text-gray-500" /> {detailModal.entry.owner.phone ?? 'Not on user doc'}</div>
                  <div><span className="text-gray-500">Referral Code:</span> <span className="font-mono">{detailModal.entry.owner.referralCode ?? '—'}</span></div>
                  <div><span className="text-gray-500">Registered:</span> {formatDateDisplay(detailModal.entry.owner.createdAt)}</div>
                </div>
              ) : (
                <p className="text-red-300">No matching `users` profile document found.</p>
              )}
            </div>

            {/* Tenant Section */}
            <div className="bg-black/40 border border-white/5 rounded-2xl p-4 space-y-2 text-xs">
              <div className="flex items-center gap-2 font-bold text-gray-200">
                <Crown size={14} className="text-emerald-400" /> Tenant Record (`tenants/{detailModal.entry.tenant?.canonicalTenantId ?? 'missing'}`)
              </div>
              {detailModal.entry.tenant ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-gray-300 pt-1">
                  <div><span className="text-gray-500">Canonical ID:</span> <span className="font-mono">{detailModal.entry.tenant.canonicalTenantId}</span></div>
                  <div><span className="text-gray-500">Slug:</span> <span className="font-mono">{detailModal.entry.tenant.slug ?? '—'}</span></div>
                  <div><span className="text-gray-500">Status:</span> {detailModal.entry.tenant.status ?? '—'} ({detailModal.entry.tenant.storeStatus ?? 'draft'})</div>
                  <div><span className="text-gray-500">Plan / Sub:</span> {detailModal.entry.tenant.subscriptionPlan ?? '—'} / {detailModal.entry.tenant.subscriptionStatus ?? 'none'}</div>
                  <div><span className="text-gray-500">Trial Expires:</span> {formatDateDisplay(detailModal.entry.tenant.trialExpiresAt)}</div>
                  <div><span className="text-gray-500">KYC Level:</span> {detailModal.entry.tenant.kycVerificationLevel ?? 0} ({detailModal.entry.tenant.kycStatus ?? 'pending'})</div>
                  <div><span className="text-gray-500">Owner Ref (ownerId):</span> <span className="font-mono">{detailModal.entry.tenant.ownerReference.ownerId ?? '—'}</span></div>
                  <div><span className="text-gray-500">Owner Ref (ownerUid):</span> <span className="font-mono">{detailModal.entry.tenant.ownerReference.ownerUid ?? '—'}</span></div>
                </div>
              ) : (
                <p className="text-amber-300">No matching `tenants` document found for referenced tenant ID.</p>
              )}
            </div>

            {/* Linked Tenants for Owner */}
            {ownerLinkedTenants.length > 1 && (
              <div className="bg-black/40 border border-white/5 rounded-2xl p-4 space-y-2 text-xs">
                <div className="font-bold text-gray-200">All Linked Tenants ({ownerLinkedTenants.length})</div>
                <div className="flex flex-wrap gap-2">
                  {ownerLinkedTenants.map((linked) => (
                    <span
                      key={linked.entryId}
                      className="px-3 py-1 rounded-full bg-white/5 border border-white/10 text-gray-200 font-mono text-[11px]"
                    >
                      {linked.tenant?.name} ({linked.tenant?.canonicalTenantId})
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Relationship Consistency */}
            <div className="bg-black/40 border border-white/5 rounded-2xl p-4 space-y-2 text-xs">
              <div className="flex items-center gap-2 font-bold text-gray-200">
                <Link2 size={14} className="text-sky-400" /> Relationship Consistency Checks
              </div>
              <div className="grid grid-cols-2 gap-2 text-gray-300 pt-1">
                <div>Owner Profile Exists: {detailModal.entry.relationship.ownerProfileExists ? 'Yes' : 'No'}</div>
                <div>Tenant Exists: {detailModal.entry.relationship.tenantExists ? 'Yes' : 'No'}</div>
                <div>Owner → Tenant Ref: {detailModal.entry.relationship.ownerReferencesTenant ? 'Yes' : 'No'}</div>
                <div>Tenant → Owner Ref: {detailModal.entry.relationship.tenantReferencesOwner ? 'Yes' : 'No'}</div>
              </div>
              {detailModal.entry.relationship.issues.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-2">
                  {detailModal.entry.relationship.issues.map((issue) => (
                    <span
                      key={issue}
                      className="px-2.5 py-1 rounded-lg bg-red-500/15 border border-red-500/30 text-red-200 text-[11px] font-semibold"
                    >
                      {ISSUE_LABELS[issue] ?? issue}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
