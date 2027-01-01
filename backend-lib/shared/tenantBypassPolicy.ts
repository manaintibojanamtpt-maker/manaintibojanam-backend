/**
 * Global tenant-validation bypass policy for platform/readiness routes and
 * routes that enforce their own strict Firebase + tenant authorization.
 */
export function shouldBypassTenantValidation(path: string, method = 'GET'): boolean {
  const normalizedMethod = method.toUpperCase();
  const isSafeRead = normalizedMethod === 'GET' || normalizedMethod === 'HEAD';

  const isMarketplaceCatalogRead =
    isSafeRead &&
    (path === '/api/marketplace/restaurants' ||
      path.startsWith('/api/marketplace/restaurants/') ||
      path.startsWith('/api/marketplace/discovery') ||
      path.startsWith('/api/marketplace/discover') ||
      path.startsWith('/api/marketplace/search') ||
      path.startsWith('/api/marketplace/health') ||
      path.startsWith('/api/marketplace/sync/'));

  const isMarketplaceCustomerRoute =
    path.startsWith('/api/marketplace/checkout/') ||
    path.startsWith('/api/marketplace/orders');

  // Narrowest safe LiveKit exemptions (never exempt /api/voice/* broadly):
  // 1. Readiness probe: non-sensitive status only
  // 2. Token route: runs its own verifyFirebaseToken, rate limit, and tenant validation
  const isLiveKitHealth = isSafeRead && path === '/api/voice/livekit/health';
  const isLiveKitToken = normalizedMethod === 'POST' && path === '/api/voice/livekit/token';

  const isAparnaVoiceRoute =
    normalizedMethod === 'POST' && path === '/api/voice/aparna/turn';

  const isPublicBhojanosLeadRoute =
    (normalizedMethod === 'POST' &&
      (path === '/api/public/leads/bhojanos' ||
        path === '/api/public/leads/samvaad-webhook' ||
        path === '/api/public/samvaad/complete' ||
        path === '/api/public/analytics/lead-funnel' ||
        path === '/api/public/sarvam/voice-agent-webhook' ||
        path.startsWith('/api/public/sarvam/voice-agent-outbound-webhook/'))) ||
    (isSafeRead && path.startsWith('/api/public/sarvam/app-runtime/'));

  return (
    path.startsWith('/api/health') ||
    path.startsWith('/api/server-time') ||
    path.startsWith('/api/env-debug') ||
    path.startsWith('/api/firestore-') ||
    path.startsWith('/api/cron/') ||
    path.startsWith('/api/admin/') ||
    path.startsWith('/api/webhooks/') ||
    path.startsWith('/api/monitoring/') ||
    path.startsWith('/api/client-errors') ||
    path.startsWith('/api/client-config') ||
    path.startsWith('/api/notifications/') ||
    path.startsWith('/api/owner/') ||
    path.startsWith('/api/platform/') ||
    path.startsWith('/api/auth/') ||
    isMarketplaceCatalogRead ||
    isMarketplaceCustomerRoute ||
    isLiveKitHealth ||
    isLiveKitToken ||
    isAparnaVoiceRoute ||
    isPublicBhojanosLeadRoute ||
    path.startsWith('/api/ai/')
  );
}
