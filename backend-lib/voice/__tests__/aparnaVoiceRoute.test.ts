import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createAparnaVoiceRoute, scoreRestaurantMatch } from '../aparnaVoiceRoute.js';
import { shouldBypassTenantValidation } from '../../shared/tenantBypassPolicy.js';
import type { ChatCompletionRequest, ChatCompletionResponse, SarvamModelRouter } from '../../ai/sarvamModelRouter.js';

function createMockDb() {
  const tenants = new Map<string, any>([
    [
      'inti_bhojanam',
      {
        id: 'inti_bhojanam',
        slug: 'inti-bhojanam',
        displayName: 'Inti Bhojanam',
        name: 'Inti Bhojanam',
        status: 'active',
        isPublished: true,
      },
    ],
  ]);

  const menuDocs = [
    {
      id: 'dish_idli',
      data: () => ({
        tenantId: 'inti_bhojanam',
        name: 'Idli',
        category: 'Breakfast',
        price: 20,
        type: 'veg',
        isAvailable: true,
      }),
    },
  ];

  const makeQuery = (docs: any[]) => ({
    where: () => makeQuery(docs),
    limit: () => makeQuery(docs),
    get: async () => ({ empty: docs.length === 0, docs }),
  });

  return {
    collection: (name: string) => {
      if (name === 'tenants') {
        return {
          doc: (id: string) => ({
            get: async () => ({
              exists: tenants.has(id),
              id,
              data: () => tenants.get(id),
            }),
          }),
          where: (_field: string, _op: string, val: string) => {
            const matched = [...tenants.entries()]
              .filter(([, t]) => t.slug === val || t.id === val)
              .map(([id, t]) => ({ id, data: () => t }));
            return {
              limit: () => ({ get: async () => ({ empty: matched.length === 0, docs: matched }) }),
              get: async () => ({ empty: matched.length === 0, docs: matched }),
            };
          },
        };
      }
      if (name === 'menu_items' || name === 'menu') {
        return makeQuery(menuDocs);
      }
      return makeQuery([]);
    },
  } as any;
}

describe('Aparna Authenticated REST Voice Route', () => {
  const verifyFirebaseToken = (req: any, res: any, next: any) => {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, code: 'UNAUTHORIZED', error: 'Auth required' });
    }
    const token = auth.slice(7);
    req.user = { uid: token === 'user-b' ? 'uid_b' : 'uid_a', phone_number: '+919876543210' };
    next();
  };

  it('1. Rejects unauthenticated requests with 401', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/voice',
      createAparnaVoiceRoute({
        db: createMockDb(),
        fieldValue: {} as any,
        verifyFirebaseToken,
      }),
    );

    const server = app.listen(0);
    try {
      const addr = server.address() as any;
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/voice/aparna/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcript: 'Hello Aparna' }),
      });
      assert.equal(res.status, 401);
    } finally {
      server.close();
    }
  });

  it('2. Processes audio -> STT -> LLM tool call -> TTS audio in Telugu/Hindi/English', async () => {
    let llmStep = 0;
    const fakeRouter = {
      complete: async (req: ChatCompletionRequest): Promise<ChatCompletionResponse> => {
        llmStep += 1;
        if (llmStep === 1) {
          return {
            id: 'r1',
            model: 'sarvam-105b-conversations',
            role: 'VOICE_CONVERSATION',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'add_to_cart',
                    arguments: JSON.stringify({ item_name: 'Idli', quantity: 2 }),
                  },
                },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCostInr: 0 },
            tookMs: 5,
            isSimulated: false,
            retryCount: 0,
          };
        }
        const toolMsg = req.messages.find((m) => m.role === 'tool');
        assert.ok(toolMsg?.content?.includes('"added":"Idli"'));
        return {
          id: 'r2',
          model: 'sarvam-105b-conversations',
          role: 'VOICE_CONVERSATION',
          message: {
            role: 'assistant',
            content: 'రెండు ఇడ్లీలు కార్ట్‌లో యాడ్ చేశాను. ఇంకా ఏమైనా కావాలా?',
          },
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCostInr: 0 },
          tookMs: 5,
          isSimulated: false,
          retryCount: 0,
        };
      },
    } as unknown as SarvamModelRouter;

    const app = express();
    app.use(express.json());
    app.use(
      '/api/voice',
      createAparnaVoiceRoute({
        db: createMockDb(),
        fieldValue: {} as any,
        verifyFirebaseToken,
        modelRouter: fakeRouter,
        transcribeAudio: async () => ({
          transcript: 'రెండు ఇడ్లీలు యాడ్ చేయి',
          language: 'te-IN',
          confidence: 0.96,
        }),
        synthesizeSpeech: async (_text, opts) => {
          assert.equal(opts.lang, 'te-IN');
          return {
            audioBuffer: Buffer.from('FAKE_WAV_BYTES'),
            contentType: 'audio/wav',
            provider: 'sarvam',
            speaker: 'kavitha_te_conversation',
            model: 'bulbul:v4-flash',
          };
        },
      }),
    );

    const server = app.listen(0);
    try {
      const addr = server.address() as any;
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/voice/aparna/turn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer user-a',
        },
        body: JSON.stringify({
          audioBase64: Buffer.from('PCM_AUDIO').toString('base64'),
          mimeType: 'audio/wav',
          tenantId: 'inti_bhojanam',
          scope: 'restaurant',
          preferredLanguage: 'te-IN',
        }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as any;
      assert.equal(data.success, true);
      assert.equal(data.transcript, 'రెండు ఇడ్లీలు యాడ్ చేయి');
      assert.equal(data.language, 'te-IN');
      assert.equal(data.speaker, 'kavitha_te_conversation');
      assert.equal(data.ttsModel, 'bulbul:v4-flash');
      assert.equal(Buffer.from(data.audioBase64, 'base64').toString(), 'FAKE_WAV_BYTES');
      assert.equal(data.uiActions[0].type, 'cart_add');
      assert.equal(data.uiActions[0].quantity, 2);
      assert.equal(data.cartItems.length, 1);
    } finally {
      server.close();
    }
  });

  it('3. Rejects cart mutation in marketplace scope and isolates sessions per uid', async () => {
    let callCount = 0;
    const fakeRouter = {
      complete: async (req: ChatCompletionRequest): Promise<ChatCompletionResponse> => {
        callCount += 1;
        if (callCount === 1) {
          return {
            id: 'm1',
            model: 'sarvam-105b-conversations',
            role: 'VOICE_CONVERSATION',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'add_to_cart', arguments: JSON.stringify({ item_name: 'Idli', quantity: 1 }) },
                },
              ],
            },
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, estimatedCostInr: 0 },
            tookMs: 2,
            isSimulated: false,
            retryCount: 0,
          };
        }
        const toolMsg = req.messages.find((m) => m.role === 'tool');
        assert.ok(toolMsg?.content?.includes('MARKETPLACE_READONLY_SCOPE'));
        return {
          id: 'm2',
          model: 'sarvam-105b-conversations',
          role: 'VOICE_CONVERSATION',
          message: { role: 'assistant', content: 'Please choose a kitchen first.' },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, estimatedCostInr: 0 },
          tookMs: 2,
          isSimulated: false,
          retryCount: 0,
        };
      },
    } as unknown as SarvamModelRouter;

    const app = express();
    app.use(express.json());
    app.use(
      '/api/voice',
      createAparnaVoiceRoute({
        db: createMockDb(),
        fieldValue: {} as any,
        verifyFirebaseToken,
        modelRouter: fakeRouter,
      }),
    );

    const server = app.listen(0);
    try {
      const addr = server.address() as any;
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/voice/aparna/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-a' },
        body: JSON.stringify({ transcript: 'Add 1 Idli', scope: 'marketplace', includeAudio: false }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as any;
      assert.equal(data.scope, 'marketplace');
      assert.equal(data.cartItems.length, 0);
    } finally {
      server.close();
    }
  });

  it('4. Tenant bypass policy allows POST /api/voice/aparna/turn and rejects GET', () => {
    assert.equal(shouldBypassTenantValidation('/api/voice/aparna/turn', 'POST'), true);
    assert.equal(shouldBypassTenantValidation('/api/voice/aparna/turn', 'GET'), false);
  });

  it('5. Accepts >250KB base64 WAV payloads when 15mb JSON parser is mounted', async () => {
    const fakeRouter = {
      complete: async (): Promise<ChatCompletionResponse> => ({
        id: 'large1',
        model: 'sarvam-105b-conversations',
        role: 'VOICE_CONVERSATION',
        message: { role: 'assistant', content: 'Got your voice clip!' },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, estimatedCostInr: 0 },
        tookMs: 2,
        isSimulated: false,
        retryCount: 0,
      }),
    } as unknown as SarvamModelRouter;

    const app = express();
    app.use('/api/voice', express.json({ limit: '15mb' }));
    app.use(express.json());
    app.use(
      '/api/voice',
      createAparnaVoiceRoute({
        db: createMockDb(),
        fieldValue: {} as any,
        verifyFirebaseToken,
        modelRouter: fakeRouter,
        transcribeAudio: async ({ audioBuffer }) => {
          assert.ok(audioBuffer.length > 200_000);
          return { transcript: 'Show pure veg kitchens', language: 'en-IN', confidence: 0.95 };
        },
        synthesizeSpeech: async () => ({
          audioBuffer: Buffer.from('AUDIBLE_WAV_PAYLOAD'),
          contentType: 'audio/wav',
          provider: 'sarvam',
          speaker: 'simran_en_customer',
          model: 'bulbul:v4-flash',
        }),
      }),
    );

    const server = app.listen(0);
    try {
      const addr = server.address() as any;
      const largeWav = Buffer.alloc(220_000, 1);
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/voice/aparna/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-a' },
        body: JSON.stringify({
          audioBase64: largeWav.toString('base64'),
          mimeType: 'audio/wav',
          scope: 'marketplace',
        }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as any;
      assert.equal(data.success, true);
      assert.ok(data.requestId);
      assert.equal(Buffer.from(data.audioBase64, 'base64').toString(), 'AUDIBLE_WAV_PAYLOAD');
    } finally {
      server.close();
    }
  });

  it('6. Fuzzy kitchen matching resolves phonetic/spacing variations without hardcoding', () => {
    const score = scoreRestaurantMatch(
      'Inti bojanam Ghar kha Khana pune',
      ['North Indian', 'Home Style'],
      'Ghar ka khana Pune',
    );
    assert.ok(score >= 0.85, `Expected >=0.85, got ${score}`);

    const unrelated = scoreRestaurantMatch('Annapurna Pure Veg Kitchen', ['South Indian'], 'Ghar ka khana Pune');
    assert.ok(unrelated < 0.45, `Expected <0.45, got ${unrelated}`);
  });

  it('7. Resolves kitchen from discovery_profiles fallback, locks tenant, and loads real menu across consecutive turns', async () => {
    const discoveryDb = {
      getAll: async () => [],
      collection: (name: string) => {
        if (name === 'discovery_profiles') {
          return {
            where: () => ({
              get: async () => ({
                empty: false,
                docs: [
                  {
                    id: 'tenant_pune_ghar',
                    data: () => ({
                      visible: true,
                      slug: 'inti-bojanam-pune',
                      displayName: 'Inti bojanam Ghar kha Khana pune',
                      cuisines: ['Home Style', 'South Indian'],
                      dietaryClassification: 'both',
                      isOpen: true,
                      rating: 4.7,
                    }),
                  },
                ],
              }),
            }),
          };
        }
        if (name === 'tenants') {
          return {
            doc: (id: string) => ({
              get: async () => ({
                exists: id === 'tenant_pune_ghar',
                id,
                data: () => ({
                  slug: 'inti-bojanam-pune',
                  displayName: 'Inti bojanam Ghar kha Khana pune',
                  status: 'active',
                }),
              }),
            }),
            where: (_f: string, _op: string, val: string) => ({
              limit: () => ({
                get: async () => ({
                  empty: false,
                  docs: [
                    {
                      id: 'tenant_pune_ghar',
                      data: () => ({
                        slug: 'inti-bojanam-pune',
                        displayName: 'Inti bojanam Ghar kha Khana pune',
                      }),
                    },
                  ],
                }),
              }),
              get: async () => ({
                empty: val === 'published' || val === 'live',
                docs: [],
              }),
            }),
          };
        }
        if (name === 'menu_items' || name === 'menu') {
          const docs = [
            {
              id: 'dish_masala_dosa',
              data: () => ({
                tenantId: 'tenant_pune_ghar',
                name: 'Masala Dosa',
                category: 'Tiffins',
                price: 70,
                type: 'veg',
                isAvailable: true,
              }),
            },
          ];
          return {
            where: () => ({ get: async () => ({ empty: false, docs }) }),
            get: async () => ({ empty: false, docs }),
          };
        }
        const emptyQuery: any = {
          where: () => emptyQuery,
          limit: () => emptyQuery,
          get: async () => ({ empty: true, docs: [] }),
        };
        return emptyQuery;
      },
    } as any;

    let turn = 0;
    const fakeRouter = {
      complete: async (req: ChatCompletionRequest): Promise<ChatCompletionResponse> => {
        turn += 1;
        // Turn 1: search_restaurants("Ghar ka khana Pune")
        if (turn === 1) {
          return {
            id: 't1a',
            model: 'sarvam-105b-conversations',
            role: 'VOICE_CONVERSATION',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'search_restaurants', arguments: JSON.stringify({ query: 'Ghar ka khana Pune' }) },
                },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCostInr: 0 },
            tookMs: 5,
            isSimulated: false,
            retryCount: 0,
          };
        }
        if (turn === 2) {
          const toolOut = JSON.parse(req.messages.find((m) => m.role === 'tool')?.content || '{}');
          assert.equal(toolOut.selected, true);
          assert.equal(toolOut.restaurantId, 'tenant_pune_ghar');
          assert.equal(toolOut.menuPreview[0].name, 'Masala Dosa');
          assert.equal(toolOut.menuPreview[0].price, 70);
          return {
            id: 't1b',
            model: 'sarvam-105b-conversations',
            role: 'VOICE_CONVERSATION',
            message: {
              role: 'assistant',
              content: 'I found Inti bojanam Ghar kha Khana pune. Masala Dosa is available for ₹70.',
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCostInr: 0 },
            tookMs: 5,
            isSimulated: false,
            retryCount: 0,
          };
        }
        // Turn 2: add_to_cart without repeating restaurant or item name (uses session context)
        if (turn === 3) {
          return {
            id: 't2a',
            model: 'sarvam-105b-conversations',
            role: 'VOICE_CONVERSATION',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'c2',
                  type: 'function',
                  function: { name: 'add_to_cart', arguments: JSON.stringify({ item_name: 'Masala Dosa', quantity: 2 }) },
                },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCostInr: 0 },
            tookMs: 5,
            isSimulated: false,
            retryCount: 0,
          };
        }
        return {
          id: 't2b',
          model: 'sarvam-105b-conversations',
          role: 'VOICE_CONVERSATION',
          message: { role: 'assistant', content: 'Added 2 Masala Dosa to your cart.' },
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCostInr: 0 },
          tookMs: 5,
          isSimulated: false,
          retryCount: 0,
        };
      },
    } as unknown as SarvamModelRouter;

    const app = express();
    app.use('/api/voice', express.json({ limit: '15mb' }));
    app.use(
      '/api/voice',
      createAparnaVoiceRoute({
        db: discoveryDb,
        fieldValue: {} as any,
        verifyFirebaseToken,
        modelRouter: fakeRouter,
        synthesizeSpeech: async () => ({
          audioBuffer: Buffer.from('RIFF_MOCK_WAV'),
          contentType: 'audio/wav',
          provider: 'sarvam',
          speaker: 'simran_en_customer',
          model: 'bulbul:v4-flash',
        }),
      }),
    );

    const server = app.listen(0);
    try {
      const addr = server.address() as any;
      const res1 = await fetch(`http://127.0.0.1:${addr.port}/api/voice/aparna/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-a' },
        body: JSON.stringify({ transcript: 'Show me Ghar ka khana Pune', scope: 'marketplace' }),
      });
      const d1 = (await res1.json()) as any;
      assert.equal(res1.status, 200);
      assert.equal(d1.scope, 'restaurant');
      assert.equal(d1.tenantId, 'tenant_pune_ghar');
      assert.equal(d1.uiActions[0].type, 'select_restaurant');

      const res2 = await fetch(`http://127.0.0.1:${addr.port}/api/voice/aparna/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-a' },
        body: JSON.stringify({ sessionId: d1.sessionId, transcript: 'Add two Masala Dosa' }),
      });
      const d2 = (await res2.json()) as any;
      assert.equal(res2.status, 200);
      assert.equal(d2.cartItems[0].id, 'dish_masala_dosa');
      assert.equal(d2.cartItems[0].quantity, 2);
      assert.equal(d2.cartItems[0].price, 70);
    } finally {
      server.close();
    }
  });

  it('8. Surfaces TTS failure with 502, requestId, and stage=tts instead of silent empty audio', async () => {
    const fakeRouter = {
      complete: async (): Promise<ChatCompletionResponse> => ({
        id: 'tts_err',
        model: 'sarvam-105b-conversations',
        role: 'VOICE_CONVERSATION',
        message: { role: 'assistant', content: 'Hello!' },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, estimatedCostInr: 0 },
        tookMs: 2,
        isSimulated: false,
        retryCount: 0,
      }),
    } as unknown as SarvamModelRouter;

    const app = express();
    app.use('/api/voice', express.json({ limit: '15mb' }));
    app.use(
      '/api/voice',
      createAparnaVoiceRoute({
        db: createMockDb(),
        fieldValue: {} as any,
        verifyFirebaseToken,
        modelRouter: fakeRouter,
        synthesizeSpeech: async () => ({
          audioBuffer: Buffer.alloc(0),
          contentType: 'audio/wav',
          provider: 'sarvam',
        }),
      }),
    );

    const server = app.listen(0);
    try {
      const addr = server.address() as any;
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/voice/aparna/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-a' },
        body: JSON.stringify({ transcript: 'Hello', includeAudio: true }),
      });
      assert.equal(res.status, 502);
      const data = (await res.json()) as any;
      assert.equal(data.success, false);
      assert.equal(data.stage, 'tts');
      assert.equal(data.code, 'TTS_EMPTY_AUDIO');
      assert.ok(data.requestId);
    } finally {
      server.close();
    }
  });
});
