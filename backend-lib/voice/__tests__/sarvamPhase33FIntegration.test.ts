import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createVoiceSttRoute, resetSttProviderForTests } from '../voiceSttRoute.js';
import { createVoiceTtsRoute } from '../../api/routes/voiceTtsRoute.js';
import { resetTtsProviderForTests } from '../omniRouteTts.js';

async function withServer(app: express.Express, fn: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('Phase 3.3F — Unified Sarvam STT/TTS Route Contracts', () => {
  it('validates Saaras v4 mode and rejects unsupported modes and oversized audio', async () => {
    const app = express();
    app.use(express.json({ limit: '15mb' }));
    app.use('/api/voice', createVoiceSttRoute());

    await withServer(app, async (baseUrl) => {
      const badModeRes = await fetch(`${baseUrl}/api/voice/stt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64: Buffer.from('RIFFdemo').toString('base64'),
          mode: 'invalid_mode',
        }),
      });
      assert.equal(badModeRes.status, 400);
      const badModeBody = (await badModeRes.json()) as { code: string };
      assert.equal(badModeBody.code, 'STT_INVALID_AUDIO');

      const hugeRes = await fetch(`${baseUrl}/api/voice/stt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(10 * 1024 * 1024 + 100).toString('base64'),
          mode: 'transcribe',
        }),
      });
      assert.equal(hugeRes.status, 413);
    });
  });

  it('returns explicit X-Voice-Source=SARVAM_BULBUL_V4 and X-Voice-Authentic-Aparna=true on Bulbul v4 synthesis', async () => {
    const prevKey = process.env.SARVAM_API_KEY;
    const prevMode = process.env.FF_OB_VOICE_PROVIDER;
    const prevFetch = globalThis.fetch;
    process.env.SARVAM_API_KEY = 'test-key-redacted';
    process.env.FF_OB_VOICE_PROVIDER = 'sarvam';
    resetTtsProviderForTests();

    const fakeWav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://127.0.0.1:')) {
        return prevFetch(input, init);
      }
      return new Response(JSON.stringify({ audios: [fakeWav.toString('base64')] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const app = express();
      app.use(express.json());
      app.use('/api/voice', createVoiceTtsRoute());

      await withServer(app, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/voice/tts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: 'నమస్కారం',
            lang: 'te-IN',
            voiceId: 'aparna',
          }),
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-voice-source'), 'SARVAM_BULBUL_V4');
        assert.equal(res.headers.get('x-voice-provider'), 'sarvam');
        assert.equal(res.headers.get('x-voice-model'), 'bulbul:v4-flash');
        assert.equal(res.headers.get('x-voice-speaker'), 'kavitha_te_conversation');
        assert.equal(res.headers.get('x-voice-authentic-aparna'), 'true');
      });
    } finally {
      globalThis.fetch = prevFetch;
      process.env.SARVAM_API_KEY = prevKey;
      process.env.FF_OB_VOICE_PROVIDER = prevMode;
      resetTtsProviderForTests();
      resetSttProviderForTests();
    }
  });
});
