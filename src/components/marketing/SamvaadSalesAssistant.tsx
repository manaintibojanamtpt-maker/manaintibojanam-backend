import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AgentState,
  BrowserAudioInterface,
  ConversationAgent,
  InteractionType,
  type InteractionConfig,
} from 'sarvam-conv-ai-sdk/browser';
import {
  CheckCircle2,
  Globe,
  Loader2,
  Mic,
  PhoneOff,
  Send,
  Sparkles,
  Volume2,
  X,
} from 'lucide-react';
import {
  getSarvamAppRuntimeProxyBaseUrl,
  submitWebsiteSamvaadLead,
  trackLeadFunnelEvent,
} from '../../services/api';
import {
  buildWebsiteLeadPayload,
  createInitialSamvaadDraft,
  deriveFeaturesForPainPoint,
  evaluateWebsiteConsent,
  getSamvaadCopy,
  getStepPrompt,
  mapLanguageToSarvamName,
  normalizeIndianMobile,
  SAMVAAD_LANGUAGES,
  type SamvaadDraft,
  type SamvaadLanguage,
  type SamvaadStep,
} from './samvaadLeadFlow';
import { runWithSarvamProxyFetch } from './sarvamProxyFetch';

export const SARVAM_WEB_AGENT_CONFIG = {
  org_id: '01a08039-1e39-7463-9122-ce4e92095a08',
  workspace_id: '01a08039-1e41-7470-8f4d-7b91353c80a0',
  app_id: 'BhojanOS-Sa-192e1674-7679',
  version: 1,
} as const;

export type VoiceConnectionStatus =
  | 'IDLE'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'LISTENING'
  | 'SPEAKING'
  | 'ERROR'
  | 'STOPPED';

interface ChatMessage {
  id: string;
  sender: 'assistant' | 'user';
  text: string;
}

function getOrCreateAnonymousSessionId(): string {
  const key = 'bhojanos_samvaad_session_id';
  try {
    const existing = window.sessionStorage.getItem(key);
    if (existing) return existing;
    const generated = `web_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    window.sessionStorage.setItem(key, generated);
    return generated;
  } catch {
    return `web_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function mapSdkStateToStatus(state: AgentState): VoiceConnectionStatus {
  switch (state) {
    case AgentState.CONNECTING:
      return 'CONNECTING';
    case AgentState.CONNECTED:
      return 'CONNECTED';
    case AgentState.LISTENING:
      return 'LISTENING';
    case AgentState.SPEAKING:
      return 'SPEAKING';
    case AgentState.ERROR:
      return 'ERROR';
    default:
      return 'IDLE';
  }
}

function formatStatusLabel(status: VoiceConnectionStatus): string {
  switch (status) {
    case 'CONNECTING':
      return 'Connecting voice session…';
    case 'CONNECTED':
      return 'Connected — Ready';
    case 'LISTENING':
      return 'Listening…';
    case 'SPEAKING':
      return 'BhojanOS AI is speaking…';
    case 'ERROR':
      return 'Could not start voice session';
    case 'STOPPED':
      return 'Voice session ended';
    default:
      return 'Ready when you are';
  }
}

export function SamvaadSalesAssistant() {
  const [open, setOpen] = useState(false);
  const [voiceStatus, setVoiceStatus] = useState<VoiceConnectionStatus>('IDLE');
  const [muted, setMuted] = useState(false);
  const [sarvamInteractionId, setSarvamInteractionId] = useState<string | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [liveTranscripts, setLiveTranscripts] = useState<ChatMessage[]>([]);

  const [step, setStep] = useState<SamvaadStep>('language');
  const [draft, setDraft] = useState<SamvaadDraft>(() => createInitialSamvaadDraft('en'));
  const [messages, setMessages] = useState<ChatMessage[]>(() => [
    {
      id: 'init-0',
      sender: 'assistant',
      text: getSamvaadCopy('en').greeting,
    },
  ]);
  const [inputValue, setInputValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const agentRef = useRef<ConversationAgent | null>(null);
  const startingRef = useRef(false);
  const startedRef = useRef(false);
  const visitTrackedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const copy = useMemo(() => getSamvaadCopy(draft.language), [draft.language]);
  const currentPrompt = useMemo(() => getStepPrompt(step, draft), [step, draft]);

  useEffect(() => {
    if (visitTrackedRef.current) return;
    visitTrackedRef.current = true;
    void trackLeadFunnelEvent('website_visit');
  }, []);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, liveTranscripts, open, step]);

  // Dispose Sarvam ConversationAgent cleanly on unmount
  useEffect(() => {
    return () => {
      const active = agentRef.current;
      agentRef.current = null;
      startingRef.current = false;
      if (active) {
        void active.stop().catch(() => {});
      }
    };
  }, []);

  const appendMessage = (sender: 'assistant' | 'user', text: string) => {
    setMessages((prev) => [
      ...prev,
      { id: `${sender}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, sender, text },
    ]);
  };

  const appendTranscript = (sender: 'assistant' | 'user', text: string) => {
    const clean = text.trim();
    if (!clean) return;
    setLiveTranscripts((prev) => [
      ...prev,
      { id: `tr-${sender}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, sender, text: clean },
    ]);
  };

  const stopVoiceSession = async () => {
    startingRef.current = false;
    const active = agentRef.current;
    agentRef.current = null;
    if (active) {
      const capturedId = active.getInteractionId();
      if (capturedId) {
        setSarvamInteractionId(capturedId);
      }
      try {
        await active.stop();
      } catch {
        // ignore stop errors during cleanup
      }
    }
    setMuted(false);
    setVoiceStatus('STOPPED');
  };

  const startVoiceSession = async () => {
    if (agentRef.current || startingRef.current) return;
    startingRef.current = true;
    setVoiceError(null);
    setVoiceStatus('CONNECTING');

    if (!startedRef.current) {
      startedRef.current = true;
      void trackLeadFunnelEvent('conversation_start');
    }

    const proxyBaseUrl = getSarvamAppRuntimeProxyBaseUrl();

    try {
      const audioInterface = new BrowserAudioInterface();
      const agent = new ConversationAgent({
        apiKey: '',
        baseUrl: proxyBaseUrl,
        platform: 'browser',
        config: {
          org_id: SARVAM_WEB_AGENT_CONFIG.org_id,
          workspace_id: SARVAM_WEB_AGENT_CONFIG.workspace_id,
          app_id: SARVAM_WEB_AGENT_CONFIG.app_id,
          version: SARVAM_WEB_AGENT_CONFIG.version,
          interaction_type: InteractionType.CALL,
          user_identifier: getOrCreateAnonymousSessionId(),
          user_identifier_type: 'custom',
          input_sample_rate: 16000,
          output_sample_rate: 16000,
          initial_language_name: mapLanguageToSarvamName(
            draft.language,
          ) as InteractionConfig['initial_language_name'],
        },
        audioInterface,
        stateCallback: (nextState) => {
          setVoiceStatus(mapSdkStateToStatus(nextState));
          const id = agent.getInteractionId();
          if (id) {
            setSarvamInteractionId(id);
          }
        },
        transcriptCallback: async (msg: any) => {
          const text = msg?.text || msg?.transcript || msg?.content || '';
          if (text) appendTranscript('user', String(text));
        },
        textCallback: async (msg: any) => {
          const text = msg?.text || msg?.content || '';
          if (text) appendTranscript('assistant', String(text));
        },
        startCallback: async () => {
          const id = agent.getInteractionId();
          if (id) {
            setSarvamInteractionId(id);
            setDraft((d) => ({ ...d, interactionId: id, channel: 'web_voice' }));
          }
        },
        endCallback: async () => {
          const id = agent.getInteractionId();
          if (id) {
            setSarvamInteractionId(id);
          }
          agentRef.current = null;
          startingRef.current = false;
          setMuted(false);
          setVoiceStatus('STOPPED');
          void trackLeadFunnelEvent('conversation_complete');
        },
      });

      agentRef.current = agent;
      await runWithSarvamProxyFetch(proxyBaseUrl, () => agent.start());
      const id = agent.getInteractionId();
      if (id) {
        setSarvamInteractionId(id);
        setDraft((d) => ({ ...d, interactionId: id, channel: 'web_voice' }));
      }
    } catch (err: any) {
      const active = agentRef.current;
      agentRef.current = null;
      if (active) {
        try {
          await active.stop();
        } catch {
          // ignore cleanup failure
        }
      }
      setVoiceStatus('ERROR');
      const rawMsg = String(err?.message || err?.name || '');
      if (
        rawMsg.toLowerCase().includes('permission') ||
        rawMsg.toLowerCase().includes('notallowed') ||
        rawMsg.toLowerCase().includes('denied')
      ) {
        setVoiceError(
          'Microphone access was blocked. Allow mic access to talk by voice, or continue via text below.',
        );
      } else {
        setVoiceError(
          rawMsg || 'Unable to connect voice right now. Please retry or continue via text below.',
        );
      }
    } finally {
      startingRef.current = false;
    }
  };

  // Opening the widget shows the welcome UI in IDLE without auto-starting voice or mic
  const handleOpen = () => {
    setOpen(true);
    setVoiceStatus((prev) => (prev === 'STOPPED' ? 'IDLE' : prev));
    void trackLeadFunnelEvent('widget_open');
  };

  const handleClose = () => {
    setOpen(false);
    if (agentRef.current) {
      void stopVoiceSession();
    } else {
      setVoiceStatus('IDLE');
    }
  };

  const handleToggleMute = () => {
    const active = agentRef.current;
    if (!active) return;
    if (active.isMuted()) {
      active.unmute();
      setMuted(false);
    } else {
      active.mute();
      setMuted(true);
    }
  };

  const handleReset = () => {
    void stopVoiceSession();
    const fresh = createInitialSamvaadDraft(draft.language);
    setDraft(fresh);
    setStep('language');
    setVoiceStatus('IDLE');
    setInputValue('');
    setErrorMessage(null);
    setVoiceError(null);
    setLiveTranscripts([]);
    setSubmitting(false);
    startedRef.current = false;
    setMessages([
      {
        id: `init-${Date.now()}`,
        sender: 'assistant',
        text: getSamvaadCopy(fresh.language).greeting,
      },
    ]);
  };

  const handleLanguageChange = (lang: SamvaadLanguage) => {
    const nextDraft: SamvaadDraft = { ...draft, language: lang };
    setDraft(nextDraft);
    if (step === 'language' && voiceStatus === 'IDLE') {
      setMessages([
        {
          id: `init-${lang}-${Date.now()}`,
          sender: 'assistant',
          text: getSamvaadCopy(lang).greeting,
        },
      ]);
      return;
    }
    if (step === 'language') {
      if (!startedRef.current) {
        startedRef.current = true;
        void trackLeadFunnelEvent('conversation_start');
      }
      const nextStep: SamvaadStep = 'business_type';
      setStep(nextStep);
      appendMessage('user', SAMVAAD_LANGUAGES.find((l) => l.code === lang)?.native || lang);
      appendMessage('assistant', getStepPrompt(nextStep, nextDraft).body);
    }
  };

  const submitFinalLead = async (finalDraft: SamvaadDraft) => {
    if (finalDraft.contactConsent !== 'GRANTED') {
      setStep('declined_end');
      appendMessage('assistant', getSamvaadCopy(finalDraft.language).declinedMsg);
      void trackLeadFunnelEvent('conversation_complete');
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const payload = buildWebsiteLeadPayload({
        ...finalDraft,
        interactionId: sarvamInteractionId || finalDraft.interactionId,
      });
      await submitWebsiteSamvaadLead(payload);
      setStep('submitted');
      appendMessage('assistant', getSamvaadCopy(finalDraft.language).submittedMsg);
      void trackLeadFunnelEvent('conversation_complete');
    } catch (err: any) {
      setErrorMessage(
        err?.message || 'Unable to submit your request right now. Please try again.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const advanceFlow = async (rawInput: string) => {
    const value = rawInput.trim();
    if (!value || submitting) return;
    setErrorMessage(null);

    if (!startedRef.current) {
      startedRef.current = true;
      void trackLeadFunnelEvent('conversation_start');
    }

    if (step === 'language') {
      const maybeLang = SAMVAAD_LANGUAGES.find(
        (l) =>
          l.code === value.toLowerCase() ||
          l.label.toLowerCase() === value.toLowerCase() ||
          l.native === value,
      );
      if (maybeLang) {
        const nextDraft: SamvaadDraft = { ...draft, language: maybeLang.code };
        setDraft(nextDraft);
        setStep('business_type');
        appendMessage('user', maybeLang.native);
        appendMessage('assistant', getStepPrompt('business_type', nextDraft).body);
        return;
      }
      const nextDraft = { ...draft, businessType: value };
      setDraft(nextDraft);
      appendMessage('user', value);
      setStep('city');
      appendMessage('assistant', getStepPrompt('city', nextDraft).body);
      return;
    }

    appendMessage('user', value);

    switch (step) {
      case 'business_type': {
        const nextDraft = { ...draft, businessType: value };
        setDraft(nextDraft);
        setStep('city');
        appendMessage('assistant', getStepPrompt('city', nextDraft).body);
        break;
      }
      case 'city': {
        const nextDraft = { ...draft, city: value };
        setDraft(nextDraft);
        setStep('outlet_count');
        appendMessage('assistant', getStepPrompt('outlet_count', nextDraft).body);
        break;
      }
      case 'outlet_count': {
        const parsed = parseInt(value.replace(/\D+/g, ''), 10);
        const count = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 500) : 1;
        const nextDraft = { ...draft, outletCount: count };
        setDraft(nextDraft);
        setStep('pain_point');
        appendMessage('assistant', getStepPrompt('pain_point', nextDraft).body);
        break;
      }
      case 'pain_point': {
        const nextDraft = {
          ...draft,
          primaryPainPoint: value,
          interestedFeatures: deriveFeaturesForPainPoint(value),
        };
        setDraft(nextDraft);
        void trackLeadFunnelEvent('business_qualified');
        setStep('value_pitch');
        appendMessage('assistant', getStepPrompt('value_pitch', nextDraft).body);
        break;
      }
      case 'value_pitch': {
        setStep('contact_identity');
        appendMessage('assistant', getStepPrompt('contact_identity', draft).body);
        break;
      }
      case 'contact_identity': {
        const parts = value.split(/[,|-]/).map((s) => s.trim()).filter(Boolean);
        const customerName = parts[0] || value;
        const businessName = parts[1] || `${customerName}'s Kitchen`;
        const nextDraft = { ...draft, customerName, businessName };
        setDraft(nextDraft);
        setStep('mobile_number');
        appendMessage('assistant', getStepPrompt('mobile_number', nextDraft).body);
        break;
      }
      case 'mobile_number': {
        const normalized = normalizeIndianMobile(value);
        if (!normalized) {
          appendMessage('assistant', copy.invalidMobile);
          return;
        }
        const nextDraft = { ...draft, mobileNumber: normalized };
        setDraft(nextDraft);
        void trackLeadFunnelEvent('mobile_collected');
        setStep('explicit_consent');
        appendMessage('assistant', getStepPrompt('explicit_consent', nextDraft).body);
        break;
      }
      case 'explicit_consent': {
        const consent =
          value === 'GRANTED'
            ? 'GRANTED'
            : value === 'DECLINED'
              ? 'DECLINED'
              : evaluateWebsiteConsent(value);
        const nextDraft: SamvaadDraft = { ...draft, contactConsent: consent };
        setDraft(nextDraft);
        if (consent !== 'GRANTED') {
          setStep('declined_end');
          appendMessage('assistant', copy.declinedMsg);
          void trackLeadFunnelEvent('conversation_complete');
          return;
        }
        void trackLeadFunnelEvent('consent_granted');
        setStep('preferred_time');
        appendMessage('assistant', getStepPrompt('preferred_time', nextDraft).body);
        break;
      }
      case 'preferred_time': {
        const nextDraft: SamvaadDraft = {
          ...draft,
          preferredContactTime: value,
        };
        setDraft(nextDraft);
        await submitFinalLead(nextDraft);
        break;
      }
      default:
        break;
    }
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = inputValue.trim();
    if (!text) return;
    setInputValue('');
    await advanceFlow(text);
  };

  const isLiveConnected =
    voiceStatus === 'CONNECTED' || voiceStatus === 'LISTENING' || voiceStatus === 'SPEAKING';

  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={handleOpen}
          data-testid="samvaad-launcher"
          aria-label="Talk to BhojanOS"
          className="fixed bottom-[calc(1.25rem+env(safe-area-inset-bottom))] right-[calc(1.25rem+env(safe-area-inset-right))] z-[90] flex items-center gap-3 rounded-full bg-gradient-to-r from-[#D97706] to-[#F59E0B] px-4 py-3 text-black shadow-[0_14px_40px_-10px_rgba(245,158,11,0.55)] transition hover:scale-[1.03] active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-black/15">
            <Sparkles size={17} />
          </span>
          <span className="text-left leading-tight">
            <span className="block text-xs font-black tracking-tight sm:text-sm">
              {copy.widgetTitle}
            </span>
            <span className="hidden text-[10px] font-semibold text-black/80 sm:block">
              AI Sales & Onboarding
            </span>
          </span>
        </button>
      )}

      {open && (
        <aside
          data-testid="samvaad-drawer"
          data-voice-status={voiceStatus}
          aria-label="Talk to BhojanOS assistant"
          className="fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-[calc(1rem+env(safe-area-inset-right))] z-[95] flex w-[calc(100vw-2rem)] max-w-[400px] flex-col overflow-hidden rounded-3xl border border-amber-500/20 bg-[#0B0B0D] text-white shadow-2xl"
          style={{ maxHeight: 'min(84vh, 640px)' }}
        >
          {/* Header */}
          <div className="flex items-start justify-between gap-3 border-b border-white/10 bg-[#141417] px-4 py-3.5">
            <div>
              <div className="flex items-center gap-2">
                <span className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-amber-500/20 text-amber-400">
                  <Sparkles size={14} />
                </span>
                <h2 className="text-sm font-black tracking-tight text-white">
                  {copy.widgetTitle}
                </h2>
              </div>
              <p className="mt-1 text-[11px] text-zinc-400">{copy.widgetSubtitle}</p>
            </div>
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close Talk to BhojanOS"
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
            >
              <X size={16} />
            </button>
          </div>

          {/* Language Switcher */}
          <div className="flex items-center gap-1.5 overflow-x-auto border-b border-white/10 bg-[#111114] px-3 py-2">
            <Globe size={12} className="shrink-0 text-amber-400" />
            {SAMVAAD_LANGUAGES.map((lang) => (
              <button
                key={lang.code}
                type="button"
                onClick={() => handleLanguageChange(lang.code)}
                className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold transition ${
                  draft.language === lang.code
                    ? 'bg-amber-500 text-black'
                    : 'bg-white/5 text-zinc-300 hover:bg-white/10'
                }`}
              >
                {lang.native}
              </button>
            ))}
          </div>

          {/* Explicit User-Initiated Voice Bar */}
          <div className="border-b border-white/10 bg-[#131317] px-4 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                {voiceStatus === 'SPEAKING' ? (
                  <Volume2 size={14} className="shrink-0 text-emerald-400 animate-pulse" />
                ) : voiceStatus === 'LISTENING' || voiceStatus === 'CONNECTED' ? (
                  <Mic size={14} className="shrink-0 text-amber-400 animate-pulse" />
                ) : voiceStatus === 'CONNECTING' ? (
                  <Loader2 size={14} className="shrink-0 text-amber-400 animate-spin" />
                ) : (
                  <Sparkles size={14} className="shrink-0 text-amber-400" />
                )}
                <div className="truncate text-[11px] font-semibold text-zinc-200">
                  {formatStatusLabel(voiceStatus)}
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {isLiveConnected ? (
                  <>
                    <button
                      type="button"
                      onClick={handleToggleMute}
                      data-testid="samvaad-mute-btn"
                      aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                      className={`rounded-lg px-2 py-1 text-[10px] font-bold border ${
                        muted
                          ? 'border-amber-500/40 bg-amber-500/20 text-amber-300'
                          : 'border-white/10 bg-white/5 text-zinc-200 hover:bg-white/10'
                      }`}
                    >
                      {muted ? 'Unmute' : 'Mute'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void stopVoiceSession()}
                      data-testid="samvaad-stop-btn"
                      aria-label="End voice call"
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/20 px-2 py-1 text-[10px] font-bold text-rose-200 hover:bg-rose-500/30"
                    >
                      <PhoneOff size={11} /> Stop
                    </button>
                  </>
                ) : voiceStatus === 'CONNECTING' ? (
                  <span className="text-[10px] font-bold text-amber-300">Connecting…</span>
                ) : (
                  <button
                    type="button"
                    data-testid="samvaad-start-voice"
                    onClick={() => void startVoiceSession()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-[#D97706] to-[#F59E0B] px-3 py-1.5 text-[11px] font-black text-black shadow hover:brightness-105"
                  >
                    {voiceStatus === 'ERROR' ? (
                      <>
                        <Mic size={11} /> Retry Voice
                      </>
                    ) : (
                      <>
                        <Mic size={11} /> Start Voice
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>
            {sarvamInteractionId && (
              <div className="mt-1 text-[10px] font-mono text-zinc-500 truncate">
                Session: {sarvamInteractionId}
              </div>
            )}
            {voiceError && (
              <div className="mt-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
                {voiceError}
              </div>
            )}
          </div>

          {/* Welcome Greeting, Live Voice Transcripts & Text Chat */}
          <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-3 text-sm">
            {liveTranscripts.length > 0 && (
              <div className="space-y-2 rounded-2xl border border-amber-500/20 bg-amber-500/5 p-2.5">
                <div className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                  Live Voice Transcript
                </div>
                {liveTranscripts.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex ${msg.sender === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[88%] rounded-xl px-3 py-1.5 text-xs ${
                        msg.sender === 'user'
                          ? 'bg-amber-500/90 font-semibold text-black'
                          : 'bg-[#1c1c20] text-zinc-100 border border-white/10'
                      }`}
                    >
                      {msg.text}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex ${msg.sender === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[88%] whitespace-pre-line rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${
                    msg.sender === 'user'
                      ? 'bg-amber-500 font-semibold text-black'
                      : 'border border-white/10 bg-[#18181c] text-zinc-100'
                  }`}
                >
                  {msg.text}
                </div>
              </div>
            ))}

            {currentPrompt.quickReplies && currentPrompt.quickReplies.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {currentPrompt.quickReplies.map((qr) => (
                  <button
                    key={qr.value}
                    type="button"
                    disabled={submitting}
                    onClick={() => void advanceFlow(qr.value)}
                    className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-bold text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-50"
                  >
                    {qr.label}
                  </button>
                ))}
              </div>
            )}

            {step === 'submitted' && (
              <div className="flex items-center gap-2 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-300">
                <CheckCircle2 size={16} className="shrink-0" />
                <span>
                  Demo request recorded. Reference: {sarvamInteractionId || draft.interactionId}
                </span>
              </div>
            )}

            {errorMessage && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                <div>{errorMessage}</div>
                <button
                  type="button"
                  onClick={() => void submitFinalLead(draft)}
                  className="mt-1.5 font-bold underline"
                >
                  Retry submission
                </button>
              </div>
            )}
          </div>

          {/* Footer Input */}
          <div className="border-t border-white/10 bg-[#141417] p-3">
            {step === 'submitted' || step === 'declined_end' ? (
              <button
                type="button"
                onClick={handleReset}
                className="w-full rounded-xl bg-white/10 py-2 text-xs font-bold text-white hover:bg-white/15"
              >
                Start New Conversation
              </button>
            ) : (
              <form onSubmit={handleFormSubmit} className="flex items-center gap-2">
                <input
                  type="text"
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                  placeholder={currentPrompt.inputPlaceholder || 'Or type your reply...'}
                  disabled={submitting}
                  className="flex-1 rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-amber-500/50 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={submitting || !inputValue.trim()}
                  aria-label="Send reply"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500 text-black transition hover:bg-amber-400 disabled:opacity-40"
                >
                  {submitting ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
                </button>
              </form>
            )}
          </div>
        </aside>
      )}
    </>
  );
}

export default SamvaadSalesAssistant;
