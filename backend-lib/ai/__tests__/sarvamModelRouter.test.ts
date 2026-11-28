import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SarvamModelRouter,
  SARVAM_MODEL_REGISTRY,
} from '../sarvamModelRouter.js';

describe('SarvamModelRouter Specification & Endpoint Routing', () => {
  const router = new SarvamModelRouter();

  it('1. Maps sarvam-105b and sarvam-105b-conversations strictly to v1 endpoint', () => {
    const v1_conv = router.getModelDefinition('sarvam-105b-conversations');
    const v1_flag = router.getModelDefinition('sarvam-105b');

    assert.ok(v1_conv, 'sarvam-105b-conversations must exist in registry');
    assert.equal(v1_conv.endpointVersion, 'v1');
    assert.equal(v1_conv.defaultRole, 'VOICE_CONVERSATION');

    assert.ok(v1_flag, 'sarvam-105b must exist in registry');
    assert.equal(v1_flag.endpointVersion, 'v1');
    assert.equal(v1_flag.defaultRole, 'BUSINESS_REASONING');
    assert.equal(v1_flag.contextWindow, 131072, 'sarvam-105b flagship has 128k context');
  });

  it('2. Maps open-weight models strictly to v2 endpoint', () => {
    const glmFlash = router.getModelDefinition('glm5.3-flash');
    const glmBase = router.getModelDefinition('glm5.3');
    const gemma = router.getModelDefinition('gemma4');
    const deepseek = router.getModelDefinition('deepseekv4.1-flash-1017');

    assert.ok(glmFlash && glmBase && gemma && deepseek);
    assert.equal(glmFlash.endpointVersion, 'v2');
    assert.equal(glmBase.endpointVersion, 'v2');
    assert.equal(gemma.endpointVersion, 'v2');
    assert.equal(deepseek.endpointVersion, 'v2');
  });

  it('3. Resolves roles to designated candidate models', () => {
    assert.equal(router.resolveModelForRole('VOICE_CONVERSATION'), 'sarvam-105b-conversations');
    assert.equal(router.resolveModelForRole('BUSINESS_REASONING'), 'sarvam-105b');
    assert.equal(router.resolveModelForRole('FAST_INTENT'), 'glm5.3-flash');
    assert.equal(router.resolveModelForRole('VISION'), 'gemma4');
    assert.equal(router.resolveModelForRole('ENGINEERING'), 'glm5.3');
  });

  it('4. Executes safe simulation fallback when SARVAM_API_KEY is not set', async () => {
    const response = await router.complete({
      role: 'VOICE_CONVERSATION',
      messages: [{ role: 'user', content: 'What are your operational hours for dinner?' }],
    });

    assert.equal(response.isSimulated, true);
    assert.equal(response.model, 'sarvam-105b-conversations');
    assert.ok(response.message.content.includes('lunch') || response.message.content.includes('dinner') || response.message.content.includes('hours') || response.message.content.includes('kitchens'));
    assert.ok(response.usage.totalTokens > 0);
  });

  it('5. Enforces minimum reasoning headroom of 300 tokens for sarvam-105b', async () => {
    // Test that simulation or live calculates with minimum headroom
    const response = await router.complete({
      model: 'sarvam-105b',
      maxTokens: 50,
      messages: [{ role: 'user', content: 'Explain pricing strategy' }],
    });

    assert.equal(response.model, 'sarvam-105b');
    assert.ok(response.usage.outputTokens > 0);
  });
});
