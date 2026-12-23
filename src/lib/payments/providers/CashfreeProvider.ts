import {
  IPaymentProvider,
  PaymentInitializationResponse,
  PaymentVerificationResponse,
} from '../IPaymentProvider';
import { EnvironmentConfig } from '../../../config/environment';

declare global {
  interface Window {
    Cashfree?: (options: { mode: 'sandbox' | 'production' }) => {
      checkout: (options: {
        paymentSessionId: string;
        redirectTarget?: '_self' | '_blank' | '_top' | '_modal' | HTMLElement;
      }) => Promise<{ error?: { message?: string }; redirect?: boolean; paymentDetails?: { paymentMessage?: string } }>;
    };
  }
}

const CASHFREE_SDK_URL = 'https://sdk.cashfree.com/js/v3/cashfree.js';

function loadCashfreeScript(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  if (window.Cashfree) return Promise.resolve(true);
  return new Promise((resolve) => {
    const existing = document.querySelector(`script[src="${CASHFREE_SDK_URL}"]`) as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener('load', () => resolve(Boolean(window.Cashfree)), { once: true });
      existing.addEventListener('error', () => resolve(false), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = CASHFREE_SDK_URL;
    script.async = true;
    script.onload = () => resolve(Boolean(window.Cashfree));
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

export class CashfreeProvider implements IPaymentProvider {
  id = 'cashfree';
  name = 'Online Payment (Cashfree)';

  async initializePayment(
    amount: number,
    orderId: string,
    customerData: { name: string; email: string; phone: string; tenantId: string },
    config: any,
  ): Promise<PaymentInitializationResponse> {
    try {
      const API_BASE_URL = EnvironmentConfig.getApiUrl();
      const response = await fetch(`${API_BASE_URL}/api/create-cashfree-order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          draftId: orderId,
          returnUrl: config?.returnUrl,
        }),
      });
      const data = await response.json();
      if (!data.success || !data.paymentSessionId) {
        return { success: false, error: data.error || 'Failed to create Cashfree payment session' };
      }
      return {
        success: true,
        orderId: data.orderId,
        amount: data.amount ?? amount,
        currency: data.currency || 'INR',
        providerData: {
          paymentSessionId: data.paymentSessionId,
          orderId: data.orderId,
          draftId: orderId,
          environment: data.environment || config?.environment || 'production',
          customerData,
        },
      };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Cashfree initialization error' };
    }
  }

  async verifyPayment(
    paymentResponse: any,
    orderId: string,
  ): Promise<PaymentVerificationResponse> {
    try {
      const API_BASE_URL = EnvironmentConfig.getApiUrl();
      const response = await fetch(`${API_BASE_URL}/api/verify-cashfree-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: paymentResponse?.orderId || orderId,
          draftId: paymentResponse?.draftId || orderId,
        }),
      });
      const data = await response.json();
      if (data.success && data.verified) {
        return { success: true, transactionId: data.orderId || orderId };
      }
      return { success: false, error: data.error || 'Cashfree verification failed' };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Cashfree verification error' };
    }
  }

  async executePayment(
    initializationResponse: PaymentInitializationResponse,
    onSuccess: (verificationData: any) => Promise<void>,
    onError: (error: any) => void,
  ): Promise<void> {
    const loaded = await loadCashfreeScript();
    if (!loaded || !window.Cashfree) {
      onError(new Error('Cashfree SDK failed to load.'));
      return;
    }

    const { paymentSessionId, orderId, draftId, environment } = initializationResponse.providerData || {};
    if (!paymentSessionId) {
      onError(new Error('Missing Cashfree payment session ID.'));
      return;
    }

    const cashfree = window.Cashfree({ mode: environment === 'sandbox' ? 'sandbox' : 'production' });
    const result = await cashfree.checkout({
      paymentSessionId,
      redirectTarget: '_modal',
    });

    if (result.error) {
      onError(new Error(result.error.message || 'Cashfree checkout cancelled or failed.'));
      return;
    }

    await onSuccess({ orderId, draftId });
  }
}
