import React, { useMemo, useState } from 'react';
import {
  Building2,
  Calendar,
  CheckCircle2,
  Flame,
  Globe,
  Mail,
  MessageSquare,
  Phone,
  Search,
  ShieldCheck,
  TrendingUp,
  User,
  Users,
  X,
} from 'lucide-react';
import {
  extractApiErrorMessage,
  type LeadFunnelCounts,
  type SalesLeadStatus,
} from '../../services/api';

function formatOutboundError(err: any): string {
  if (!err) return 'Failed to initiate outbound callback.';
  if (typeof err === 'string') return err;
  const rawMsg = typeof err?.message === 'string' ? err.message : '';
  if (rawMsg && rawMsg !== '[object Object]') {
    const details =
      typeof err?.details === 'string' && err.details && !rawMsg.includes(err.details)
        ? `: ${err.details}`
        : '';
    const ref = err?.correlationId ? ` [Ref: ${err.correlationId}]` : '';
    return `${rawMsg}${details}${ref}`;
  }
  const normalized = extractApiErrorMessage(err, 'Failed to initiate outbound callback.');
  return normalized.message;
}

export interface SuperAdminLeadsPanelProps {
  leads: any[];
  leadFunnel?: LeadFunnelCounts;
  onUpdateLead: (
    leadId: string,
    patch: {
      status?: SalesLeadStatus;
      assignedTo?: string | null;
      followUpNotes?: string | null;
      nextFollowUpAt?: string | null;
      convertedTenantId?: string | null;
    },
  ) => Promise<void>;
  onTriggerOutboundCall?: (
    leadId: string,
  ) => Promise<{ attemptId: string; callStatus: string }>;
}

const LEAD_STATUSES: SalesLeadStatus[] = [
  'NEW',
  'CONTACTED',
  'DEMO_SCHEDULED',
  'DEMO_COMPLETED',
  'ONBOARDING',
  'CONVERTED',
  'LOST',
];

function resolveStatus(lead: any): SalesLeadStatus {
  const raw = String(lead?.status || lead?.stage || 'NEW').toUpperCase();
  if (LEAD_STATUSES.includes(raw as SalesLeadStatus)) return raw as SalesLeadStatus;
  if (raw === 'NEW') return 'NEW';
  if (raw === 'CONTACTED') return 'CONTACTED';
  if (raw === 'CONVERTED') return 'CONVERTED';
  return 'NEW';
}

function formatTs(val: any): string {
  if (!val) return '—';
  if (typeof val === 'string') {
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? new Date(ms).toLocaleString('en-IN') : val;
  }
  if (typeof val?.seconds === 'number') {
    return new Date(val.seconds * 1000).toLocaleString('en-IN');
  }
  if (typeof val?._seconds === 'number') {
    return new Date(val._seconds * 1000).toLocaleString('en-IN');
  }
  return '—';
}

function formatSourceLabel(source?: string, channel?: string): string {
  const s = (source || 'website').toLowerCase();
  const c = (channel || '').toLowerCase();
  if (s === 'bhojanos_website') {
    return c === 'web_voice' ? 'Website · Sarvam Voice' : 'Website · Samvaad Chat';
  }
  if (c === 'outbound_telephone' || c === 'outbound') return 'Outbound Callback · Samvaad';
  if (c === 'inbound_telephone' || (s === 'sarvam_samvaad' && c.includes('phone'))) {
    return 'Inbound Telephone · Samvaad';
  }
  if (c === 'web_voice') return 'Website · Sarvam Voice';
  if (s === 'sarvam_samvaad') return `Samvaad · ${c || 'voice'}`;
  return c ? `${s} · ${c}` : s;
}

function pct(num: number, den: number): string {
  if (!den || den <= 0) return '0%';
  return `${Math.round((num / den) * 100)}%`;
}

export function getOutboundBlockingReason(lead: any): string | null {
  if (!lead) return null;
  if (lead.doNotCall === true) return 'Do Not Call enabled.';
  const autoConsent = String(lead.automatedVoiceCallConsent || 'NOT_ASKED').toUpperCase();
  if (autoConsent === 'REVOKED' || autoConsent === 'DECLINED') {
    return 'Automated AI call consent revoked.';
  }
  if (autoConsent !== 'GRANTED') {
    return 'Automated AI consent not obtained (NOT_ASKED). General contact consent alone does not authorize AI calls.';
  }
  const phone = lead.mobileNumber || lead.phone || lead.contact?.phone || '';
  if (!phone) return 'Invalid or missing phone number.';
  const outSt = String(lead.outboundCallStatus || 'NOT_QUEUED').toUpperCase();
  if (outSt === 'PENDING') {
    return 'Calling window not open (09:00–18:00 IST) or retry scheduled.';
  }
  if (outSt === 'NOT_QUEUED' && !lead.automatedVoiceCallConsentEvidence && lead.automatedVoiceCallConsentSource === 'inbound_voice') {
    return 'Consent evidence unavailable for inbound voice call.';
  }
  return null;
}

export const SuperAdminLeadsPanel: React.FC<SuperAdminLeadsPanelProps> = ({
  leads,
  leadFunnel,
  onUpdateLead,
  onTriggerOutboundCall,
}) => {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [sourceFilter, setSourceFilter] = useState<string>('ALL');
  const [tempFilter, setTempFilter] = useState<string>('ALL');
  const [outboundFilter, setOutboundFilter] = useState<string>('ALL');
  const [showTranscript, setShowTranscript] = useState(false);
  const [selectedLead, setSelectedLead] = useState<any | null>(null);

  const [editStatus, setEditStatus] = useState<SalesLeadStatus>('NEW');
  const [editAssignee, setEditAssignee] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editConvertedTenantId, setEditConvertedTenantId] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmOutbound, setConfirmOutbound] = useState(false);
  const [callingOutbound, setCallingOutbound] = useState(false);
  const [outboundError, setOutboundError] = useState<string | null>(null);

  const openDetail = (lead: any) => {
    setSelectedLead(lead);
    setEditStatus(resolveStatus(lead));
    setEditAssignee(lead.assignedTo || '');
    setEditNotes(lead.followUpNotes || '');
    setEditConvertedTenantId(lead.convertedTenantId || '');
    setConfirmOutbound(false);
    setCallingOutbound(false);
    setOutboundError(null);
    setShowTranscript(false);
  };

  const filteredLeads = useMemo(() => {
    const q = search.trim().toLowerCase();
    return leads.filter((lead) => {
      if (q) {
        const hay = [
          lead.customerName,
          lead.ownerName,
          lead.businessName,
          lead.kitchenName,
          lead.city,
          lead.mobileNumber,
          lead.phone,
          lead.contact?.phone,
          lead.interactionId,
          lead.email,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }

      const st = resolveStatus(lead);
      if (statusFilter !== 'ALL' && st !== statusFilter) return false;

      const src = String(lead.source || 'legacy').toLowerCase();
      if (sourceFilter !== 'ALL' && src !== sourceFilter) return false;

      const tmp = String(lead.leadTemperature || '').toLowerCase();
      if (tempFilter !== 'ALL' && tmp !== tempFilter) return false;

      if (outboundFilter !== 'ALL') {
        const outSt = String(lead.outboundCallStatus || '').toUpperCase();
        const qualSt = String(lead.qualificationStatus || '').toUpperCase();
        if (outboundFilter === 'AWAITING_AI_CALL' && outSt !== 'PENDING' && outSt !== 'QUEUED') return false;
        if (outboundFilter === 'CALLING' && outSt !== 'CALLING' && lead.callStatus !== 'INITIATED') return false;
        if (outboundFilter === 'AI_QUALIFIED' && qualSt !== 'QUALIFIED' && outSt !== 'COMPLETED') return false;
        if (outboundFilter === 'DEMO_REQUESTED' && lead.demoRequested !== true && st !== 'DEMO_SCHEDULED') return false;
        if (outboundFilter === 'CALLBACK_REQUESTED' && outSt !== 'CALLBACK_REQUESTED') return false;
        if (outboundFilter === 'NO_ANSWER' && outSt !== 'NO_ANSWER' && lead.callStatus !== 'NO_ANSWER') return false;
        if (outboundFilter === 'FAILED' && outSt !== 'FAILED' && lead.callStatus !== 'FAILED') return false;
        if (outboundFilter === 'HUMAN_FOLLOW_UP' && outSt !== 'HUMAN_HANDOFF' && lead.humanHandoffRequired !== true) return false;
        if (outboundFilter === 'DO_NOT_CALL' && outSt !== 'DO_NOT_CALL' && lead.doNotCall !== true) return false;
      }

      return true;
    });
  }, [leads, search, statusFilter, sourceFilter, tempFilter, outboundFilter]);

  const funnel = useMemo(() => {
    const base = leadFunnel ?? {
      website_visit: 0,
      widget_open: 0,
      conversation_start: 0,
      conversation_complete: 0,
      business_qualified: 0,
      mobile_collected: 0,
      consent_granted: 0,
      leads_registered: leads.length,
      demos_scheduled: leads.filter((l) => resolveStatus(l) === 'DEMO_SCHEDULED').length,
      demos_completed: leads.filter((l) => resolveStatus(l) === 'DEMO_COMPLETED').length,
      onboardings_started: leads.filter((l) => resolveStatus(l) === 'ONBOARDING').length,
      customers_converted: leads.filter((l) => resolveStatus(l) === 'CONVERTED').length,
    };
    return base;
  }, [leadFunnel, leads]);

  const handleSaveDetail = async () => {
    if (!selectedLead) return;
    setSaving(true);
    try {
      await onUpdateLead(selectedLead.id, {
        status: editStatus,
        assignedTo: editAssignee.trim() || null,
        followUpNotes: editNotes.trim() || null,
        convertedTenantId: editConvertedTenantId.trim() || null,
      });
      setSelectedLead(null);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row gap-4 justify-between items-start sm:items-end">
        <div>
          <h2 className="text-2xl sm:text-3xl font-black text-white tracking-tight">Sales Leads & Pipeline</h2>
          <p className="text-sm text-gray-400 mt-1 font-medium">
            Centralized BhojanOS CRM (`salesPipeline`) for website, Samvaad AI, and inbound telephone leads.
          </p>
        </div>
      </div>

      {/* Funnel & Attribution Metrics */}
      <div className="bg-[#151515] border border-white/5 rounded-3xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-gray-400">
            <TrendingUp size={14} className="text-orange-400" /> Conversion Funnel & Attribution
          </div>
          <div className="text-[11px] text-gray-400">
            Chat → Lead: <span className="text-white font-bold">{pct(funnel.leads_registered, funnel.conversation_start)}</span> ·
            Lead → Demo: <span className="text-white font-bold">{pct(funnel.demos_scheduled + funnel.demos_completed + funnel.onboardings_started + funnel.customers_converted, funnel.leads_registered)}</span> ·
            Demo → Customer: <span className="text-emerald-400 font-bold">{pct(funnel.customers_converted, funnel.demos_completed + funnel.onboardings_started + funnel.customers_converted)}</span>
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2.5 text-xs">
          {[
            { label: 'Website Visitors', value: funnel.website_visit },
            { label: 'Widget Opens', value: funnel.widget_open },
            { label: 'Chats Started', value: funnel.conversation_start },
            { label: 'Consent Granted', value: funnel.consent_granted },
            { label: 'Qualified Leads', value: funnel.leads_registered },
            { label: 'Converted', value: funnel.customers_converted, highlight: true },
          ].map((m) => (
            <div key={m.label} className="bg-black/40 border border-white/5 rounded-2xl p-3">
              <div className="text-[10px] font-bold uppercase tracking-wider text-gray-500">{m.label}</div>
              <div className={`text-xl font-black mt-1 ${m.highlight ? 'text-emerald-400' : 'text-white'}`}>
                {m.value}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Search & Filters */}
      <div className="bg-[#151515] border border-white/5 rounded-3xl p-4 sm:p-5 space-y-3">
        <div className="relative">
          <Search size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search customer, business, city, mobile, or interaction ID..."
            className="w-full pl-11 pr-4 py-3 rounded-xl bg-black/50 border border-white/10 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-orange-500/60"
          />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          <select
            aria-label="Filter leads by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="ALL">All Statuses</option>
            {LEAD_STATUSES.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>

          <select
            aria-label="Filter leads by source"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="ALL">All Sources</option>
            <option value="bhojanos_website">BhojanOS Website</option>
            <option value="sarvam_samvaad">Sarvam Samvaad</option>
            <option value="legacy">Legacy / Direct</option>
          </select>

          <select
            aria-label="Filter leads by temperature"
            value={tempFilter}
            onChange={(e) => setTempFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="ALL">All Temperatures</option>
            <option value="hot">HOT</option>
            <option value="warm">WARM</option>
            <option value="nurture">NURTURE</option>
            <option value="not_qualified">NOT_QUALIFIED</option>
            <option value="unassessed">UNASSESSED</option>
            <option value="cold">COLD</option>
          </select>

          <select
            aria-label="Filter leads by AI outbound status"
            value={outboundFilter}
            onChange={(e) => setOutboundFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-black/50 border border-white/10 text-xs text-gray-200"
          >
            <option value="ALL">All AI Outbound</option>
            <option value="AWAITING_AI_CALL">Awaiting AI call</option>
            <option value="CALLING">Calling</option>
            <option value="AI_QUALIFIED">AI qualified</option>
            <option value="DEMO_REQUESTED">Demo requested</option>
            <option value="CALLBACK_REQUESTED">Callback requested</option>
            <option value="NO_ANSWER">No answer</option>
            <option value="FAILED">Failed</option>
            <option value="HUMAN_FOLLOW_UP">Human follow-up</option>
            <option value="DO_NOT_CALL">Do not call</option>
          </select>
        </div>
      </div>

      {/* Desktop Table */}
      <div className="hidden sm:block bg-[#151515] border border-white/5 rounded-3xl shadow-xl overflow-hidden">
        {filteredLeads.length > 0 ? (
          <div className="overflow-x-auto text-left">
            <table className="w-full text-left border-collapse min-w-[900px]">
              <thead>
                <tr className="border-b border-white/5 bg-[#1a1a1a]">
                  <th className="px-5 py-4 font-bold text-[10px] text-gray-400 uppercase tracking-widest">Business & Owner</th>
                  <th className="px-5 py-4 font-bold text-[10px] text-gray-400 uppercase tracking-widest">Contact & Consent</th>
                  <th className="px-5 py-4 font-bold text-[10px] text-gray-400 uppercase tracking-widest">Source & Temp</th>
                  <th className="px-5 py-4 font-bold text-[10px] text-gray-400 uppercase tracking-widest">Status</th>
                  <th className="px-5 py-4 font-bold text-[10px] text-gray-400 uppercase tracking-widest text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 text-xs">
                {filteredLeads.map((lead) => {
                  const st = resolveStatus(lead);
                  const phone = lead.mobileNumber || lead.phone || lead.contact?.phone || '—';
                  const consentStatus = lead.consent?.status || lead.contactConsent || 'UNKNOWN';
                  const verifyStatus = lead.mobileVerificationStatus || 'UNVERIFIED';
                  return (
                    <tr key={lead.id} className="hover:bg-white/[0.02] transition-colors">
                      <td className="px-5 py-4">
                        <button
                          type="button"
                          onClick={() => openDetail(lead)}
                          className="font-bold text-white text-sm hover:text-orange-400 text-left"
                        >
                          {lead.businessName || lead.kitchenName || 'Unnamed Business'}
                        </button>
                        <div className="text-gray-400 mt-0.5">
                          {lead.customerName || lead.ownerName || 'Unknown Owner'}
                          {lead.city ? ` · ${lead.city}` : ''}
                          {lead.businessType ? ` · ${lead.businessType}` : ''}
                        </div>
                      </td>
                      <td className="px-5 py-4">
                        <div className="text-gray-200 font-semibold">{phone}</div>
                        <div className="flex flex-wrap gap-1.5 mt-1">
                          <span className="px-2 py-0.5 rounded bg-white/5 text-[10px] text-gray-300">
                            {verifyStatus}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                              consentStatus === 'GRANTED'
                                ? 'bg-emerald-500/15 text-emerald-300'
                                : 'bg-amber-500/15 text-amber-300'
                            }`}
                          >
                            Consent: {consentStatus}
                          </span>
                        </div>
                      </td>
                      <td className="px-5 py-4">
                        <div className="text-gray-200">{formatSourceLabel(lead.source, lead.channel)}</div>
                        {lead.leadTemperature && (
                          <span className="inline-flex items-center gap-1 mt-1 px-2 py-0.5 rounded-full bg-orange-500/15 text-orange-300 text-[10px] font-bold uppercase">
                            <Flame size={10} /> {lead.leadTemperature}
                          </span>
                        )}
                      </td>
                      <td className="px-5 py-4">
                        <span
                          className={`inline-flex px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase border ${
                            st === 'CONVERTED'
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                              : st === 'LOST'
                                ? 'bg-red-500/15 text-red-300 border-red-500/30'
                                : st === 'DEMO_SCHEDULED' || st === 'DEMO_COMPLETED' || st === 'ONBOARDING'
                                  ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                                  : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                          }`}
                        >
                          {st}
                        </span>
                      </td>
                      <td className="px-5 py-4 text-right">
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => openDetail(lead)}
                            className="px-3 py-1.5 bg-white/5 hover:bg-white/10 text-white rounded-xl font-bold"
                          >
                            Details
                          </button>
                          {st === 'NEW' && (
                            <button
                              type="button"
                              onClick={() => void onUpdateLead(lead.id, { status: 'CONTACTED' })}
                              className="px-3 py-1.5 bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 rounded-xl font-bold"
                            >
                              Mark Contacted
                            </button>
                          )}
                          {st !== 'CONVERTED' && (
                            <button
                              type="button"
                              onClick={() => void onUpdateLead(lead.id, { status: 'CONVERTED' })}
                              className="px-3 py-1.5 bg-white hover:bg-gray-200 text-black rounded-xl font-bold"
                            >
                              Convert
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="px-6 py-16 text-center">
            <Users size={28} className="mx-auto text-gray-500 mb-3" />
            <h3 className="text-base font-bold text-white">No matching leads</h3>
            <p className="text-xs text-gray-400 mt-1">Inbound Samvaad and website leads will appear here.</p>
          </div>
        )}
      </div>

      {/* Mobile Cards */}
      <div className="sm:hidden space-y-3">
        {filteredLeads.map((lead) => {
          const st = resolveStatus(lead);
          return (
            <div key={lead.id} className="bg-[#151515] border border-white/5 p-4 rounded-2xl space-y-3 text-xs">
              <div className="flex justify-between items-start gap-2">
                <div>
                  <button
                    type="button"
                    onClick={() => openDetail(lead)}
                    className="font-bold text-white text-sm text-left"
                  >
                    {lead.businessName || lead.kitchenName || 'Unnamed Business'}
                  </button>
                  <div className="text-gray-400">{lead.customerName || lead.ownerName || 'Unknown'}</div>
                </div>
                <span className="px-2 py-0.5 rounded bg-white/10 text-[10px] font-bold text-white">{st}</span>
              </div>
              <div className="text-gray-300">
                {lead.mobileNumber || lead.phone || lead.contact?.phone || '—'} · {formatSourceLabel(lead.source, lead.channel)}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => openDetail(lead)}
                  className="flex-1 py-2 bg-white/10 rounded-xl text-white font-bold"
                >
                  Inspect Lead
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Lead Detail & Workflow Modal */}
      {selectedLead && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setSelectedLead(null)}
        >
          <div
            className="w-full max-w-3xl bg-[#151515] border border-white/10 rounded-3xl p-6 space-y-5 max-h-[88vh] overflow-y-auto text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <span className="text-[10px] font-bold uppercase tracking-widest text-orange-400">
                  Lead Record (`salesPipeline/{selectedLead.id}`)
                </span>
                <h3 className="text-xl font-black text-white mt-1">
                  {selectedLead.businessName || selectedLead.kitchenName || 'Lead Details'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedLead(null)}
                className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-gray-400 hover:text-white"
                aria-label="Close lead details"
              >
                <X size={16} />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-black/40 border border-white/5 rounded-2xl p-4 text-gray-300">
              <div className="flex items-center gap-2"><User size={13} className="text-orange-400" /> <span>Customer: <strong className="text-white">{selectedLead.customerName || selectedLead.ownerName || '—'}</strong></span></div>
              <div className="flex items-center gap-2"><Building2 size={13} className="text-orange-400" /> <span>Type / City: {selectedLead.businessType || '—'} · {selectedLead.city || '—'}</span></div>
              <div className="flex items-center gap-2"><Phone size={13} className="text-emerald-400" /> <span>Mobile: <strong className="text-white">{selectedLead.mobileNumber || selectedLead.phone || selectedLead.contact?.phone || '—'}</strong> ({selectedLead.mobileVerificationStatus || 'UNVERIFIED'})</span></div>
              <div className="flex items-center gap-2"><MessageSquare size={13} className="text-sky-400" /> <span>Preference / Time: {selectedLead.contactPreference || '—'} · {selectedLead.preferredContactTime || '—'}</span></div>
              <div className="flex items-center gap-2"><ShieldCheck size={13} className="text-emerald-400" /> <span>Consent: {selectedLead.consent?.status || selectedLead.contactConsent || '—'} ({formatTs(selectedLead.consent?.grantedAt)})</span></div>
              <div className="flex items-center gap-2"><Globe size={13} className="text-purple-400" /> <span>Source / Channel: {formatSourceLabel(selectedLead.source, selectedLead.channel)}</span></div>
              <div>Outlets: {selectedLead.outletCount ?? '—'} · Current POS: {selectedLead.currentPos || '—'}</div>
              <div>Temp: {selectedLead.leadTemperature || '—'} · Interaction ID: <span className="font-mono">{selectedLead.interactionId || '—'}</span></div>
              <div>Deployment ID: <span className="font-mono">{selectedLead.deploymentId || '—'}</span></div>
              <div>Outbound Attempt ID: <span className="font-mono">{selectedLead.lastOutboundAttemptId || '—'}</span></div>
              <div>Call Status: <strong className="text-white">{selectedLead.callStatus || '—'}</strong>{typeof selectedLead.callDuration === 'number' ? ` · ${selectedLead.callDuration}s` : ''}</div>
              {selectedLead.failureReason && <div className="text-rose-300">Failure Reason: {selectedLead.failureReason}</div>}
              <div className="flex items-center gap-2"><Calendar size={13} className="text-gray-400" /> <span>Created: {formatTs(selectedLead.createdAt)}</span></div>
              <div className="flex items-center gap-2"><CheckCircle2 size={13} className="text-gray-400" /> <span>Updated: {formatTs(selectedLead.updatedAt)}</span></div>
              {selectedLead.email && <div className="flex items-center gap-2"><Mail size={13} className="text-gray-400" /> <span>Email: {selectedLead.email}</span></div>}
            </div>

            {/* AI Outbound Qualification & Status Summary */}
            <div className="bg-black/40 border border-white/10 rounded-2xl p-4 space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-bold text-white uppercase tracking-wider text-[10px]">
                  AI Outbound Qualification & Status
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {selectedLead.doNotCall === true && (
                    <span className="px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 font-bold text-[10px] uppercase">
                      DO NOT CALL
                    </span>
                  )}
                  {selectedLead.humanHandoffRequired === true && (
                    <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 font-bold text-[10px] uppercase">
                      HUMAN FOLLOW-UP
                    </span>
                  )}
                  {selectedLead.demoRequested === true && (
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-bold text-[10px] uppercase">
                      DEMO REQUESTED
                    </span>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-gray-300">
                <div>AI Outbound Status: <strong className="text-white">{selectedLead.outboundCallStatus || 'NOT_QUEUED'}</strong></div>
                <div>
                  Auto-Call Consent:{' '}
                  <strong
                    className={
                      selectedLead.automatedVoiceCallConsent === 'GRANTED'
                        ? 'text-emerald-300'
                        : selectedLead.automatedVoiceCallConsent === 'REVOKED'
                          ? 'text-rose-300'
                          : 'text-amber-300'
                    }
                  >
                    {selectedLead.automatedVoiceCallConsent || 'NOT_ASKED'}
                  </strong>
                </div>
                <div>Auto-Consent Source: {selectedLead.automatedVoiceCallConsentSource || '—'}</div>
                <div>Auto-Consent Time: {formatTs(selectedLead.automatedVoiceCallConsentAt)}</div>
                <div>Attempt Count: <strong className="text-white">{selectedLead.outboundAttemptCount ?? (Array.isArray(selectedLead.callbackHistory) ? selectedLead.callbackHistory.length : 0)}</strong></div>
                <div>Last Attempt: {selectedLead.lastOutboundAttemptAtMs ? formatTs(new Date(selectedLead.lastOutboundAttemptAtMs).toISOString()) : '—'}</div>
                <div>Qualification Status: <strong className="text-white">{selectedLead.qualificationStatus || selectedLead.aiQualification?.qualificationStatus || '—'}</strong></div>
                <div>Disposition / Interest: {selectedLead.callDisposition || selectedLead.aiQualification?.callDisposition || '—'} · {selectedLead.leadTemperature || '—'}</div>
                <div>Demo Date: {selectedLead.preferredDemoDate || selectedLead.aiQualification?.preferredDemoDate || '—'}</div>
                <div>Callback Time: {selectedLead.preferredContactTime || selectedLead.aiQualification?.preferredContactTime || '—'}</div>
                <div>Decision Maker: {typeof selectedLead.aiQualification?.decisionMaker === 'boolean' ? (selectedLead.aiQualification.decisionMaker ? 'Yes' : 'No') : '—'} · Timeline: {selectedLead.aiQualification?.purchaseTimeline || '—'}</div>
                <div>Budget Range: {selectedLead.aiQualification?.budgetRange || '—'} · Language: {selectedLead.aiQualification?.preferredLanguage || '—'}</div>
              </div>
              {getOutboundBlockingReason(selectedLead) && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
                  <strong>Queue Diagnostic:</strong> {getOutboundBlockingReason(selectedLead)}
                </div>
              )}
              {selectedLead.automatedVoiceCallConsentEvidence && (
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-2.5 text-[11px] text-gray-200 space-y-1">
                  <div className="text-[10px] font-bold uppercase text-emerald-300">
                    Auditable Automated-Call Consent Evidence
                  </div>
                  <div>
                    <span className="text-gray-400">Question:</span>{' '}
                    {selectedLead.automatedVoiceCallConsentEvidence.questionAsked || '—'}
                  </div>
                  <div>
                    <span className="text-gray-400">Customer Response:</span>{' '}
                    <strong className="text-white">
                      {selectedLead.automatedVoiceCallConsentEvidence.customerResponse || '—'}
                    </strong>
                  </div>
                  <div className="text-gray-400">
                    Language: {selectedLead.automatedVoiceCallConsentEvidence.detectedLanguage || '—'} · Interaction:{' '}
                    <span className="font-mono">
                      {selectedLead.automatedVoiceCallConsentEvidence.interactionId || selectedLead.interactionId || '—'}
                    </span>
                  </div>
                </div>
              )}
              {selectedLead.aiQualification?.currentWorkflow && (
                <div className="text-gray-300">Current Workflow: {selectedLead.aiQualification.currentWorkflow}</div>
              )}
              {Array.isArray(selectedLead.missingFields) && selectedLead.missingFields.length > 0 && (
                <div className="text-amber-200">
                  Missing Info: <span className="font-mono">{selectedLead.missingFields.join(', ')}</span>
                </div>
              )}
              {selectedLead.callSummary && (
                <div className="rounded-xl bg-white/5 p-2.5 text-gray-200">
                  <div className="text-[10px] font-bold uppercase text-gray-400 mb-1">AI Call Summary</div>
                  {selectedLead.callSummary}
                </div>
              )}
              {selectedLead.interactionTranscript && (
                <div>
                  <button
                    type="button"
                    onClick={() => setShowTranscript((v) => !v)}
                    className="text-sky-400 font-bold underline text-[11px]"
                  >
                    {showTranscript ? 'Hide Transcript' : 'View Call Transcript'}
                  </button>
                  {showTranscript && (
                    <pre className="mt-2 max-h-44 overflow-y-auto whitespace-pre-wrap rounded-xl bg-black/60 border border-white/10 p-2.5 text-[11px] text-gray-300">
                      {typeof selectedLead.interactionTranscript === 'string'
                        ? selectedLead.interactionTranscript
                        : JSON.stringify(selectedLead.interactionTranscript, null, 2)}
                    </pre>
                  )}
                </div>
              )}
            </div>

            {/* On-Demand Outbound Callback (Consent-Gated + Explicit Confirmation) */}
            {onTriggerOutboundCall && (
              <div className="bg-black/40 border border-white/10 rounded-2xl p-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-bold text-white uppercase tracking-wider text-[10px]">
                      Sarvam Outbound Callback
                    </div>
                    <div className="text-[11px] text-gray-400">
                      Requires automatedVoiceCallConsent=GRANTED, no Do-Not-Call, and valid mobile. Caller ID: +918064271788
                    </div>
                  </div>
                  {!confirmOutbound && (
                    <button
                      type="button"
                      disabled={
                        callingOutbound ||
                        selectedLead.doNotCall === true ||
                        String(selectedLead.automatedVoiceCallConsent || '').toUpperCase() !== 'GRANTED' ||
                        !(selectedLead.mobileNumber || selectedLead.phone || selectedLead.contact?.phone)
                      }
                      onClick={() => {
                        setOutboundError(null);
                        setConfirmOutbound(true);
                      }}
                      className="px-3.5 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 font-bold disabled:opacity-40"
                    >
                      Place Outbound Callback
                    </button>
                  )}
                </div>

                {confirmOutbound && (
                  <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-2">
                    <div className="text-amber-200 font-semibold">
                      Confirm placing live Sarvam AI outbound call to{' '}
                      <span className="font-mono text-white">
                        {selectedLead.mobileNumber || selectedLead.phone || selectedLead.contact?.phone}
                      </span>
                      ?
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={callingOutbound}
                        onClick={async () => {
                          setCallingOutbound(true);
                          setOutboundError(null);
                          try {
                            const res = await onTriggerOutboundCall(selectedLead.id);
                            setSelectedLead((prev: any) =>
                              prev
                                ? {
                                    ...prev,
                                    lastOutboundAttemptId: res.attemptId,
                                    callStatus: res.callStatus,
                                  }
                                : prev,
                            );
                            setConfirmOutbound(false);
                          } catch (err: any) {
                            setOutboundError(formatOutboundError(err));
                          } finally {
                            setCallingOutbound(false);
                          }
                        }}
                        className="px-3.5 py-1.5 rounded-lg bg-amber-500 text-black font-black hover:bg-amber-400 disabled:opacity-50"
                      >
                        {callingOutbound ? 'Initiating Call...' : 'Confirm & Call Now'}
                      </button>
                      <button
                        type="button"
                        disabled={callingOutbound}
                        onClick={() => setConfirmOutbound(false)}
                        className="px-3.5 py-1.5 rounded-lg bg-white/10 text-gray-200 font-bold hover:bg-white/15"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {outboundError && (
                  <div className="text-[11px] text-rose-300 font-semibold">{outboundError}</div>
                )}

                {Array.isArray(selectedLead.callbackHistory) && selectedLead.callbackHistory.length > 0 && (
                  <div className="pt-1 border-t border-white/5 space-y-1">
                    <div className="text-[10px] font-bold uppercase text-gray-500">Callback History</div>
                    {selectedLead.callbackHistory.slice(-5).reverse().map((item: any, idx: number) => (
                      <div key={item.attemptId || idx} className="flex justify-between text-[11px] text-gray-300">
                        <span className="font-mono">{item.attemptId || item.interactionId || 'attempt'}</span>
                        <span>
                          {item.status}
                          {typeof item.duration === 'number' ? ` (${item.duration}s)` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="bg-black/40 border border-white/5 rounded-2xl p-4 space-y-2 text-gray-300">
              <div><span className="text-gray-500 font-bold uppercase text-[10px]">Primary Pain Point:</span> {selectedLead.primaryPainPoint || '—'}</div>
              <div>
                <span className="text-gray-500 font-bold uppercase text-[10px]">Interested Features:</span>{' '}
                {Array.isArray(selectedLead.interestedFeatures) && selectedLead.interestedFeatures.length > 0
                  ? selectedLead.interestedFeatures.join(', ')
                  : '—'}
              </div>
              <div><span className="text-gray-500 font-bold uppercase text-[10px]">Lead Summary:</span> {selectedLead.leadSummary || '—'}</div>
              <div><span className="text-gray-500 font-bold uppercase text-[10px]">Call Summary:</span> {selectedLead.callSummary || '—'}</div>
            </div>

            {/* Workflow Update Form */}
            <div className="bg-black/40 border border-white/5 rounded-2xl p-4 space-y-3">
              <div className="font-bold text-white uppercase tracking-wider text-[10px]">Follow-Up & Conversion Workflow</div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-gray-400 mb-1">Stage / Status</label>
                  <select
                    aria-label="Update lead status"
                    value={editStatus}
                    onChange={(e) => setEditStatus(e.target.value as SalesLeadStatus)}
                    className="w-full px-3 py-2 rounded-xl bg-[#151515] border border-white/10 text-white"
                  >
                    {LEAD_STATUSES.map((s) => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-gray-400 mb-1">Assigned To</label>
                  <input
                    type="text"
                    value={editAssignee}
                    onChange={(e) => setEditAssignee(e.target.value)}
                    placeholder="Owner / Sales rep name"
                    className="w-full px-3 py-2 rounded-xl bg-[#151515] border border-white/10 text-white"
                  />
                </div>
                <div>
                  <label className="block text-gray-400 mb-1">Converted Tenant ID</label>
                  <input
                    type="text"
                    value={editConvertedTenantId}
                    onChange={(e) => setEditConvertedTenantId(e.target.value)}
                    placeholder="e.g. express-kitchen"
                    className="w-full px-3 py-2 rounded-xl bg-[#151515] border border-white/10 text-white font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="block text-gray-400 mb-1">Follow-Up Notes</label>
                <textarea
                  rows={2}
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  placeholder="Demo notes, next steps..."
                  className="w-full px-3 py-2 rounded-xl bg-[#151515] border border-white/10 text-white"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedLead(null)}
                  className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300 font-bold"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveDetail()}
                  className="px-5 py-2 rounded-xl bg-orange-500 hover:bg-orange-400 text-black font-bold disabled:opacity-50"
                >
                  {saving ? 'Saving...' : 'Save Lead Update'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
