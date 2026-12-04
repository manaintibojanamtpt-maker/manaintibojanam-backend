/**
 * Global tenant-validation bypass policy for platform/readiness routes and
 * routes that enforce their own strict Firebase + tenant authorization.
 */
export function shouldBypassTenantValidation(path: string, method = 'GET'): boolean {
  const normalizedMethod = method.toUpperCase();
  const isSafeRead = normalizedMethod === 'GET' || normalizedMethod === 'HEAD';

  const isMarketplaceCatalogRead =
    isSafeRead &&
    (path.startsWith('/api/marketplace/restaurants/') ||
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
  const isLiveKitRoute =
    (isSafeRead && path === '/api/voice/livekit/health') ||
    (normalizedMethod === 'POST' && path === '/api/voice/livekit/token');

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
    isLiveKitRoute ||
    path.startsWith('/api/ai/')
  );
}
