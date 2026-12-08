import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { SarvamSttProvider } from '../providers/sarvamSttProvider.js';
import { SarvamTtsProvider } from '../providers/sarvamTtsProvider.js';
import {
  readVoiceConfig,
  resolveAparnaV4Speaker,
  resolveRecommendedSpeaker,
} from '../voiceConfig.js';
import { createAparnaVoiceRoute } from '../aparnaVoiceRoute.js';
import type { SarvamModelRouter } from '../../ai/sarvamModelRouter.js';

describe('Aparna Sarvam Saaras v4 & Bulbul v4-flash Upgrade', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('1. readVoiceConfig defaults to saaras:v4 (STT) and bulbul:v4-flash (TTS) without cross-wiring', () => {
    const cfg = readVoiceConfig({});
    assert.equal(cfg.sarvamSttModel, 'saaras:v4');
    assert.equal(cfg.sarvamTtsModel, 'bulbul:v4-flash');
    assert.notEqual(cfg.sarvamTtsModel, 'saaras:v4');
  });

  it('2. resolveAparnaV4Speaker maps Hindi, English, Telugu, Marathi, and fallback to verified Bulbul v4 Aparna personas', () => {
    assert.equal(resolveAparnaV4Speaker('hi-IN'), 'aparna_hi_customer');
    assert.equal(resolveAparnaV4Speaker('en-IN'), 'aparna_en_companion');
    assert.equal(resolveAparnaV4Speaker('te-IN'), 'kavitha_te_conversation');
    assert.equal(resolveAparnaV4Speaker('mr-IN'), 'ishita_mr_conversational');
    assert.equal(resolveAparnaV4Speaker('unknown'), 'aparna_hi_customer');
    assert.equal(resolveAparnaV4Speaker(undefined), 'aparna_hi_customer');
  });

  it('3. Rejects v3 speaker IDs (priya, ishita, vidya) and unsupported speakers on bulbul:v4-flash', () => {
    for (const v3Id of ['priya', 'ishita', 'vidya']) {
      assert.throws(
        () => resolveAparnaV4Speaker('hi-IN', v3Id),
        /Unsupported Bulbul v4 Aparna speaker/i,
      );
      assert.throws(
        () => resolveRecommendedSpeaker('hi-IN', v3Id, 'bulbul:v4-flash'),
        /cannot be used with bulbul:v4-flash/i,
      );
    }
    assert.throws(
      () => resolveAparnaV4Speaker('en-IN', 'unknown_speaker'),
      /Unsupported Bulbul v4 Aparna speaker/i,
    );
  });

  it('4. SarvamSttProvider explicitly sends model=saaras:v4 and preserves keyterms/language', async () => {
    let capturedForm: FormData | null = null;
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      capturedForm = init?.body as FormData;
      return new Response(
        JSON.stringify({ transcript: 'Masala Dosa', language_code: 'en-IN' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const stt = new SarvamSttProvider({ apiKey: 'test-key', model: 'saaras:v3' });
    const res = await stt.transcribe({
      audioBuffer: Buffer.from('RIFF....WAVEfmt '),
      mimeType: 'audio/wav',
      language: 'te-IN',
      mode: 'transcribe',
      model: 'saaras:v4',
      keyterms: ['Masala Dosa', 'BhojanOS'],
    });

    assert.equal(res.transcript, 'Masala Dosa');
    assert.equal(capturedForm!.get('model'), 'saaras:v4');
    assert.equal(capturedForm!.get('language_code'), 'te-IN');
    assert.equal(capturedForm!.get('mode'), 'transcribe');
    assert.ok(String(capturedForm!.get('keyterms')).includes('Masala Dosa'));
  });

  it('5. SarvamTtsProvider explicitly sends bulbul:v4-flash + v4 speaker and never falls back to bulbul:v3 on error', async () => {
    const calls: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body || '{}')));
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({
            audios: [Buffer.from('RIFFfakewav').toString('base64')],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ error: { message: 'Invalid speaker for v4' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const tts = new SarvamTtsProvider({
      apiKey: 'test-key',
      model: 'bulbul:v3',
      defaultVoice: 'priya',
    });

    const okRes = await tts.generateSpeech({
      text: 'नमस्ते!',
      language: 'hi-IN',
      voiceId: 'aparna_hi_customer',
      model: 'bulbul:v4-flash',
    });
    assert.equal(okRes.model, 'bulbul:v4-flash');
    assert.equal(okRes.speaker, 'aparna_hi_customer');
    assert.equal(calls[0].model, 'bulbul:v4-flash');
    assert.equal(calls[0].speaker, 'aparna_hi_customer');
    assert.equal(calls[0].target_language_code, 'hi-IN');

    // Second call fails with 400 — must throw and NEVER retry with bulbul:v3
    await assert.rejects(
      () =>
        tts.generateSpeech({
          text: 'Test error',
          language: 'en-IN',
          voiceId: 'aparna_en_companion',
          model: 'bulbul:v4-flash',
        }),
      /Sarvam TTS invalid request \(400\)/,
    );
    assert.equal(calls.length, 2);
  });

  it('6. POST /api/voice/aparna/turn explicitly requests saaras:v4 STT and bulbul:v4-flash TTS with Aparna personas', async () => {
    let sttModelSeen: string | undefined;
    let ttsModelSeen: string | undefined;
    let ttsSpeakerSeen: string | undefined;

    const app = express();
    app.use(express.json({ limit: '15mb' }));
    app.use(
      '/api/voice',
      createAparnaVoiceRoute({
        verifyFirebaseToken: (req: any, _res: any, next: any) => {
          req.user = { uid: 'u_v4' };
          next();
        },
        transcribeAudio: async (params) => {
          sttModelSeen = params.model;
          return { transcript: 'హలో అపర్ణ', language: 'te-IN' };
        },
        synthesizeSpeech: async (_text, opts) => {
          ttsModelSeen = opts.model;
          ttsSpeakerSeen = opts.voiceId;
          return {
            audioBuffer: Buffer.from('RIFFfake'),
            contentType: 'audio/wav',
            provider: 'sarvam',
            speaker: opts.voiceId,
            model: opts.model,
          };
        },
        modelRouter: {
          complete: async () => ({
            model: 'sarvam-105b',
            message: {
              role: 'assistant',
              content: 'నమస్కారం! నేను మీకు ఎలా సహాయం చేయగలను?',
            },
          }),
        } as unknown as SarvamModelRouter,
      }),
    );

    const server = await new Promise<import('http').Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const { port } = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/api/voice/aparna/turn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ok',
        },
        body: JSON.stringify({
          audioBase64: Buffer.from('RIFF....WAVEfmt ').toString('base64'),
          preferredLanguage: 'te-IN',
        }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(sttModelSeen, 'saaras:v4');
      assert.equal(ttsModelSeen, 'bulbul:v4-flash');
      assert.equal(ttsSpeakerSeen, 'kavitha_te_conversation');
      assert.equal(data.ttsModel, 'bulbul:v4-flash');
      assert.equal(data.speaker, 'kavitha_te_conversation');
      assert.ok(typeof data.audioBase64 === 'string' && data.audioBase64.length > 0);

      // Marathi turn preserves mr-IN and selects ishita_mr_conversational
      const mrRes = await fetch(`http://127.0.0.1:${port}/api/voice/aparna/turn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ok',
        },
        body: JSON.stringify({
          transcript: 'नमस्कार अपर्णा',
          preferredLanguage: 'mr-IN',
        }),
      });
      assert.equal(mrRes.status, 200);
      const mrData = await mrRes.json();
      assert.equal(mrData.language, 'mr-IN');
      assert.equal(mrData.ttsModel, 'bulbul:v4-flash');
      assert.equal(mrData.speaker, 'ishita_mr_conversational');
    } finally {
      server.close();
    }
  });
});
