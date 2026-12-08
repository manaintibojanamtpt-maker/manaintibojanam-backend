import { Router } from 'express';
import { generateTtsAudio } from '../../voice/omniRouteTts.js';

export type VoiceAudioSourceIdentity =
  | 'SARVAM_BULBUL_V4'
  | 'ANDROID_NATIVE_FALLBACK'
  | 'OTHER_PROVIDER'
  | 'NONE';

const VERIFIED_FEMALE_V4_SPEAKERS = new Set([
  'kavitha_te_conversation',
  'simran_en_customer',
  'ishita_enhi_customer',
  'aparna_hi_customer',
  'ritu_hi_customer',
  'aparna_en_edtech',
  'pooja_te_conversation',
]);

export function resolveVoiceSourceIdentity(
  provider: string,
  model?: string,
): VoiceAudioSourceIdentity {
  if (provider === 'sarvam' && model && model.startsWith('bulbul:v4')) {
    return 'SARVAM_BULBUL_V4';
  }
  if (provider) {
    return 'OTHER_PROVIDER';
  }
  return 'NONE';
}

export function createVoiceTtsRoute(): Router {
  const router = Router();

  router.post('/tts', async (req: any, res: any) => {
    const startMs = Date.now();
    try {
      const { text, voiceId, lang } = req.body || {};

      if (!text || typeof text !== 'string') {
        return res.status(400).json({
          error: 'Text is required and must be a string',
          voiceSource: 'NONE',
        });
      }

      const { audioBuffer, contentType, provider, speaker, model } = await generateTtsAudio(text, {
        voiceId,
        lang: typeof lang === 'string' ? lang : undefined,
      });

      if (!audioBuffer || audioBuffer.length === 0) {
        return res.status(502).json({
          error: 'Empty audio payload from TTS provider',
          code: 'TTS_EMPTY_AUDIO',
          voiceSource: 'NONE',
          statusCode: 502,
        });
      }

      const voiceSource = resolveVoiceSourceIdentity(provider, model);
      const isAuthenticAparna =
        voiceSource === 'SARVAM_BULBUL_V4' &&
        Boolean(speaker && VERIFIED_FEMALE_V4_SPEAKERS.has(speaker.toLowerCase()));

      res.set('Content-Type', contentType || 'audio/mpeg');
      res.set('Content-Length', audioBuffer.length.toString());
      res.set('X-Voice-Provider', provider);
      res.set('X-Voice-Source', voiceSource);
      res.set('X-Voice-Latency-Ms', String(Date.now() - startMs));
      if (speaker) res.set('X-Voice-Speaker', speaker);
      if (model) res.set('X-Voice-Model', model);
      res.set('X-Voice-Authentic-Aparna', isAuthenticAparna ? 'true' : 'false');
      res.status(200).send(audioBuffer);
    } catch (err: any) {
      console.error('[VoiceGateway] TTS Error:', err?.message || err);
      const statusCode = err?.statusCode || (err?.code === 'TTS_AUTH_ERROR' ? 401 : 502);
      res.status(statusCode).json({
        error: 'TTS Provider failed',
        code: err?.code || 'TTS_PROVIDER_ERROR',
        voiceSource: 'NONE',
        fallbackReason: err?.code || 'TTS_PROVIDER_ERROR',
        message: err?.message || 'Failed to synthesize audio',
        statusCode,
      });
    }
  });

  return router;
}
