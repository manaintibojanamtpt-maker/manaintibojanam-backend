import React, { useState } from 'react';
import { Mic, Sparkles } from 'lucide-react';
import { OwnerVoiceAssistantModal } from './OwnerVoiceAssistantModal';
import { useOwnerTenantId } from '../../../hooks/useOwnerTenantId';

export const OwnerVoiceAssistantLauncher: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const tenantId = useOwnerTenantId();

  if (!tenantId) return null;

  return (
    <>
      <div
        className="fixed z-40 bottom-[calc(88px+var(--fy-safe-bottom,0px))] right-[max(1rem,var(--fy-safe-right,0px))] lg:bottom-[max(1.25rem,var(--fy-safe-bottom,0px))] lg:right-[max(1.5rem,var(--fy-safe-right,0px))]"
      >
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          className="fy-primary fy-focus group relative flex items-center gap-2 rounded-full px-4 py-2.5 text-sm font-bold shadow-[0_14px_30px_-10px_color-mix(in_srgb,var(--fy-950)_65%,transparent)] transition-transform duration-200 hover:scale-[1.03]"
          aria-label="Open BhojanOS Voice Assistant"
        >
          <div className="relative flex items-center justify-center">
            <Mic className="h-4 w-4" />
            <span className="absolute -top-1 -right-1 flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#f2f8f4] opacity-75"></span>
              <span className="relative inline-flex h-2 w-2 rounded-full bg-[#f2f8f4]"></span>
            </span>
          </div>
          <span className="tracking-tight">Voice AI</span>
          <Sparkles className="h-3.5 w-3.5 opacity-80 transition-transform group-hover:rotate-12" />
        </button>
      </div>

      <OwnerVoiceAssistantModal isOpen={isOpen} onClose={() => setIsOpen(false)} />
    </>
  );
};
