import type { Express, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getSarvamModelRouter, type ChatCompletionRequest } from './sarvamModelRouter.js';

export function registerSarvamTokenFactoryRoutes(app: Express) {
  const router = getSarvamModelRouter();

  const aiRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    message: { ok: false, error: 'Too many AI requests. Please slow down.' },
    standardHeaders: true,
    legacyHeaders: false,
  });

  // 1. Chat Completions
  app.post(
    '/api/ai/token-factory/chat',
    aiRateLimiter,
    async (req: Request, res: Response) => {
      try {
        const { role, model, messages, temperature, maxTokens } = req.body;

        if (!messages || !Array.isArray(messages) || messages.length === 0) {
          return res.status(400).json({
            ok: false,
            error: 'Missing or invalid "messages" array in request body.',
          });
        }

        const request: ChatCompletionRequest = {
          role,
          model,
          messages,
          temperature,
          maxTokens,
          tenantId: req.headers['x-tenant-id'] as string,
          customerId: req.headers['x-customer-id'] as string,
        };

        const result = await router.complete(request);
        return res.json({
          ok: true,
          data: result,
        });
      } catch (err: any) {
        return res.status(500).json({
          ok: false,
          error: err.message || 'Internal AI router error',
        });
      }
    }
  );

  // 2. Discover Models
  app.get('/api/ai/token-factory/models', (_req: Request, res: Response) => {
    try {
      const models = router.getRegisteredModels();
      return res.json({
        ok: true,
        count: models.length,
        models,
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 3. Usage & Token Budgets
  app.get('/api/ai/token-factory/usage', (_req: Request, res: Response) => {
    try {
      const summary = router.getUsageSummary();
      return res.json({
        ok: true,
        summary,
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}
