import { Router } from 'express';
import { generateTtsAudio } from '../../voice/omniRouteTts.js';

export function createVoiceTtsRoute(): Router {
  const router = Router();

  router.post('/tts', async (req: any, res: any) => {
    try {
      const { text, voiceId, lang } = req.body || {};
      
      if (!text || typeof text !== 'string') {
        return res.status(400).json({ error: 'Text is required and must be a string' });
      }

      const { audioBuffer, contentType, provider, speaker, model } = await generateTtsAudio(text, {
        voiceId,
        lang: typeof lang === 'string' ? lang : undefined,
      });

      res.set('Content-Type', contentType || 'audio/mpeg');
      res.set('Content-Length', audioBuffer.length.toString());
      res.set('X-Voice-Provider', provider);
      if (speaker) res.set('X-Voice-Speaker', speaker);
      if (model) res.set('X-Voice-Model', model);
      const isAuthenticAparna =
        speaker === 'kavitha_te_conversation' ||
        speaker === 'simran_en_customer' ||
        speaker === 'ishita_enhi_customer';
      res.set('X-Voice-Authentic-Aparna', isAuthenticAparna ? 'true' : 'false');
      res.status(200).send(audioBuffer);
    } catch (err: any) {
      console.error('[VoiceGateway] TTS Error:', err?.message || err);
      const statusCode = err?.statusCode || (err?.code === 'TTS_AUTH_ERROR' ? 401 : 502);
      res.status(statusCode).json({
        error: 'TTS Provider failed',
        code: err?.code || 'TTS_PROVIDER_ERROR',
        message: err?.message || 'Failed to synthesize audio',
        statusCode,
      });
    }
  });

  return router;
}
