import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRecommendedSpeaker } from '../voiceConfig.js';
import { resolveVoiceSourceIdentity } from '../../api/routes/voiceTtsRoute.js';
import { SarvamModelRouter } from '../../ai/sarvamModelRouter.js';

describe('Phase 3.3E Tracks B/C/D — Sarvam Female Voice Identity & Token Factory Routing', () => {
  it('resolves verified female Bulbul v4 personas and rejects male speaker fallback', () => {
    assert.equal(
      resolveRecommendedSpeaker('te-IN', 'aparna', 'bulbul:v4-flash'),
      'kavitha_te_conversation',
    );
    assert.equal(
      resolveRecommendedSpeaker('en-IN', 'aparna', 'bulbul:v4-flash'),
      'simran_en_customer',
    );
    assert.equal(
      resolveRecommendedSpeaker('hi-IN', 'aparna', 'bulbul:v4-flash'),
      'ishita_enhi_customer',
    );
    assert.equal(
      resolveRecommendedSpeaker('hi-IN', 'aparna_hi_customer', 'bulbul:v4-flash'),
      'aparna_hi_customer',
    );
    assert.throws(
      () => resolveRecommendedSpeaker('en-IN', 'aditya', 'bulbul:v4-flash'),
      /male voice incompatible/i,
    );
  });

  it('distinguishes authentic Sarvam Bulbul v4 from other providers and none', () => {
    assert.equal(resolveVoiceSourceIdentity('sarvam', 'bulbul:v4-flash'), 'SARVAM_BULBUL_V4');
    assert.equal(resolveVoiceSourceIdentity('sarvam', 'bulbul:v3'), 'OTHER_PROVIDER');
    assert.equal(resolveVoiceSourceIdentity('openai', 'tts-1'), 'OTHER_PROVIDER');
    assert.equal(resolveVoiceSourceIdentity('', undefined), 'NONE');
  });

  it('does not retry non-retryable 401 auth errors in SarvamModelRouter', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('Unauthorized', { status: 401 });
    }) as typeof fetch;

    try {
      const router = new SarvamModelRouter({ apiKey: 'test-key-redacted' });
      const res = await router.complete({
        role: 'FAST_INTENT',
        messages: [{ role: 'user', content: 'hi' }],
      });
      assert.equal(calls, 1);
      assert.equal(res.isSimulated, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
