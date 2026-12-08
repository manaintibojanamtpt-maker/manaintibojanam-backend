/**
 * Normalizes structured backend / provider error payloads (e.g. Sarvam 422
 * `{ error: { message, data: { details } } }`) into a human-readable string
 * without ever rendering `[object Object]`.
 */
export function extractApiErrorMessage(
  payload: Record<string, unknown> | null | undefined,
  fallback = 'Platform request failed',
): { message: string; details?: string; code?: string } {
  if (!payload || typeof payload !== 'object') {
    return { message: fallback };
  }
  const errVal = payload.error;
  const errObj = errVal && typeof errVal === 'object' ? (errVal as Record<string, unknown>) : null;
  const errData =
    errObj?.data && typeof errObj.data === 'object'
      ? (errObj.data as Record<string, unknown>)
      : null;

  const baseMsg =
    (typeof errVal === 'string' && errVal.trim()) ||
    (typeof errObj?.message === 'string' && errObj.message.trim()) ||
    (typeof payload.message === 'string' && payload.message.trim()) ||
    fallback;

  const details =
    (typeof payload.details === 'string' && payload.details.trim()) ||
    (typeof errData?.details === 'string' && errData.details.trim()) ||
    (typeof payload.detail === 'string' && payload.detail.trim()) ||
    undefined;

  const code =
    (typeof payload.code === 'string' && payload.code.trim()) ||
    (typeof errObj?.code === 'string' && errObj.code.trim()) ||
    undefined;

  const message = details && !baseMsg.includes(details) ? `${baseMsg}: ${details}` : baseMsg;
  return { message, details, code };
}
