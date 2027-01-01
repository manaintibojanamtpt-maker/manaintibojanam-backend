import winston from 'winston';

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [new winston.transports.Console()],
});

export type SarvamModelRole =
  | 'VOICE_CONVERSATION'
  | 'BUSINESS_REASONING'
  | 'FAST_INTENT'
  | 'VISION'
  | 'ENGINEERING';

export interface SarvamModelDefinition {
  readonly id: string;
  readonly name: string;
  readonly defaultRole: SarvamModelRole;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly inputCostPer1kTokensInr: number;
  readonly outputCostPer1kTokensInr: number;
  readonly capabilities: {
    readonly chat: boolean;
    readonly coding: boolean;
    readonly vision: boolean;
    readonly indianLanguages: boolean;
    readonly toolCalling: boolean;
  };
  readonly endpointVersion: 'v1' | 'v2';
}

export const SARVAM_MODEL_REGISTRY: Record<string, SarvamModelDefinition> = {
  'sarvam-105b-conversations': {
    id: 'sarvam-105b-conversations',
    name: 'Sarvam 105B Conversations',
    defaultRole: 'VOICE_CONVERSATION',
    contextWindow: 32768,
    maxOutputTokens: 4096,
    inputCostPer1kTokensInr: 0.15,
    outputCostPer1kTokensInr: 0.45,
    capabilities: {
      chat: true,
      coding: false,
      vision: false,
      indianLanguages: true,
      toolCalling: true,
    },
    endpointVersion: 'v1',
  },
  'sarvam-105b': {
    id: 'sarvam-105b',
    name: 'Sarvam 105B',
    defaultRole: 'BUSINESS_REASONING',
    contextWindow: 131072,
    maxOutputTokens: 4096,
    inputCostPer1kTokensInr: 0.18,
    outputCostPer1kTokensInr: 0.50,
    capabilities: {
      chat: true,
      coding: true,
      vision: false,
      indianLanguages: true,
      toolCalling: true,
    },
    endpointVersion: 'v1',
  },
  'glm5.3-flash': {
    id: 'glm5.3-flash',
    name: 'GLM 5.3 Flash',
    defaultRole: 'FAST_INTENT',
    contextWindow: 65536,
    maxOutputTokens: 2048,
    inputCostPer1kTokensInr: 0.05,
    outputCostPer1kTokensInr: 0.15,
    capabilities: {
      chat: true,
      coding: true,
      vision: false,
      indianLanguages: true,
      toolCalling: true,
    },
    endpointVersion: 'v2',
  },
  'gemma4': {
    id: 'gemma4',
    name: 'Gemma 4 31B',
    defaultRole: 'VISION',
    contextWindow: 32768,
    maxOutputTokens: 4096,
    inputCostPer1kTokensInr: 0.12,
    outputCostPer1kTokensInr: 0.36,
    capabilities: {
      chat: true,
      coding: false,
      vision: true,
      indianLanguages: true,
      toolCalling: false,
    },
    endpointVersion: 'v2',
  },
  'glm5.3': {
    id: 'glm5.3',
    name: 'GLM 5.3',
    defaultRole: 'ENGINEERING',
    contextWindow: 131072,
    maxOutputTokens: 8192,
    inputCostPer1kTokensInr: 0.25,
    outputCostPer1kTokensInr: 0.75,
    capabilities: {
      chat: true,
      coding: true,
      vision: true,
      indianLanguages: true,
      toolCalling: true,
    },
    endpointVersion: 'v2',
  },
  'deepseekv4.1-flash-1017': {
    id: 'deepseekv4.1-flash-1017',
    name: 'DeepSeek V4.1 Flash',
    defaultRole: 'FAST_INTENT',
    contextWindow: 65536,
    maxOutputTokens: 4096,
    inputCostPer1kTokensInr: 0.08,
    outputCostPer1kTokensInr: 0.20,
    capabilities: {
      chat: true,
      coding: true,
      vision: false,
      indianLanguages: true,
      toolCalling: true,
    },
    endpointVersion: 'v2',
  },
};

export interface SarvamToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export interface SarvamToolDefinition {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | null;
  readonly tool_calls?: readonly SarvamToolCall[];
  readonly tool_call_id?: string;
  readonly name?: string;
}

export interface ChatCompletionRequest {
  readonly role?: SarvamModelRole;
  readonly model?: string;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly SarvamToolDefinition[];
  readonly toolChoice?: 'auto' | 'none' | 'required';
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly tenantId?: string;
  readonly customerId?: string;
  readonly strictLive?: boolean;
}

export interface ChatCompletionResponse {
  readonly id: string;
  readonly model: string;
  readonly role: SarvamModelRole;
  readonly message: ChatMessage;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
    readonly estimatedCostInr: number;
  };
  readonly tookMs: number;
  readonly isSimulated: boolean;
  readonly retryCount: number;
}

export interface TokenUsageRecord {
  readonly timestamp: string;
  readonly model: string;
  readonly role: SarvamModelRole;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
  readonly estimatedCostInr: number;
  readonly tenantId?: string;
}

// In-memory telemetry buffer for audit & cost tracking
const usageRecords: TokenUsageRecord[] = [];

export class ProviderUnavailableError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'AI_PROVIDER_UNAVAILABLE';
  constructor(message = 'AI provider credentials are not configured.') {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

export class ProviderUpstreamError extends Error {
  public readonly statusCode = 502;
  public readonly code = 'AI_PROVIDER_ERROR';
  public readonly retryable = true;
  constructor(message = 'AI provider request failed.') {
    super(message);
    this.name = 'ProviderUpstreamError';
  }
}

export class SarvamModelRouter {
  private readonly baseUrl: string;
  private readonly apiKey: string | null;
  private readonly allowSimulation: boolean;
  private readonly roleModelMapping: Record<SarvamModelRole, string>;

  constructor(options?: {
    baseUrl?: string;
    apiKey?: string | null;
    allowSimulation?: boolean;
    roleMapping?: Partial<Record<SarvamModelRole, string>>;
  }) {
    this.baseUrl = (options?.baseUrl || process.env.SARVAM_API_BASE_URL || 'https://api.sarvam.ai/v2').replace(/\/$/, '');
    this.apiKey = options?.apiKey ?? process.env.SARVAM_API_KEY ?? null;
    const env = (process.env.NODE_ENV || '').toLowerCase();
    const isNonTestEnv = env === 'production' || env === 'staging';
    this.allowSimulation =
      options?.allowSimulation ?? (!isNonTestEnv && process.env.ALLOW_AI_SIMULATION !== 'false');

    this.roleModelMapping = {
      VOICE_CONVERSATION:
        options?.roleMapping?.VOICE_CONVERSATION ||
        process.env.SARVAM_ROLE_VOICE_CONVERSATION ||
        'sarvam-105b-conversations',
      BUSINESS_REASONING:
        options?.roleMapping?.BUSINESS_REASONING ||
        process.env.SARVAM_ROLE_BUSINESS_REASONING ||
        'sarvam-105b',
      FAST_INTENT:
        options?.roleMapping?.FAST_INTENT ||
        process.env.SARVAM_ROLE_FAST_INTENT ||
        'glm5.3-flash',
      VISION:
        options?.roleMapping?.VISION ||
        process.env.SARVAM_ROLE_VISION ||
        'gemma4',
      ENGINEERING:
        options?.roleMapping?.ENGINEERING ||
        process.env.SARVAM_ROLE_ENGINEERING ||
        'glm5.3',
    };
  }

  public resolveModelForRole(role: SarvamModelRole): string {
    return this.roleModelMapping[role] || 'sarvam-105b-conversations';
  }

  public getModelDefinition(modelId: string): SarvamModelDefinition | undefined {
    return SARVAM_MODEL_REGISTRY[modelId];
  }

  public getRegisteredModels(): readonly SarvamModelDefinition[] {
    return Object.values(SARVAM_MODEL_REGISTRY);
  }

  public getUsageSummary(tenantId?: string) {
    let totalInput = 0;
    let totalOutput = 0;
    let totalCost = 0;
    const byModel: Record<string, { requests: number; tokens: number; costInr: number }> = {};

    const scopedRecords = tenantId
      ? usageRecords.filter((r) => r.tenantId === tenantId)
      : usageRecords;

    for (const record of scopedRecords) {
      totalInput += record.inputTokens;
      totalOutput += record.outputTokens;
      totalCost += record.estimatedCostInr;

      if (!byModel[record.model]) {
        byModel[record.model] = { requests: 0, tokens: 0, costInr: 0 };
      }
      byModel[record.model].requests += 1;
      byModel[record.model].tokens += record.inputTokens + record.outputTokens;
      byModel[record.model].costInr += record.estimatedCostInr;
    }

    return {
      totalRequests: scopedRecords.length,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      totalTokens: totalInput + totalOutput,
      totalEstimatedCostInr: Math.round(totalCost * 1000) / 1000,
      breakdownByModel: byModel,
    };
  }

  public async complete(request: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const startMs = Date.now();
    const effectiveRole: SarvamModelRole = request.role || 'VOICE_CONVERSATION';
    const effectiveModel = request.model || this.resolveModelForRole(effectiveRole);

    const modelDef = this.getModelDefinition(effectiveModel) || {
      id: effectiveModel,
      name: effectiveModel,
      defaultRole: effectiveRole,
      contextWindow: 32768,
      maxOutputTokens: 2048,
      inputCostPer1kTokensInr: 0.10,
      outputCostPer1kTokensInr: 0.30,
      capabilities: { chat: true, coding: false, vision: false, indianLanguages: true, toolCalling: true },
      endpointVersion: 'v2' as const,
    };

    // Fail closed when credentials are missing unless explicit test simulation is enabled
    if (!this.apiKey) {
      if (request.strictLive || !this.allowSimulation) {
        throw new ProviderUnavailableError('SARVAM_API_KEY is not configured');
      }
      return this.executeSimulationResponse(request, effectiveRole, effectiveModel, modelDef, startMs);
    }

    // Live Execution with Bounded Retries (429 / 503)
    let lastError: Error | null = null;
    let retryCount = 0;
    const maxRetries = 2;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        if (attempt > 0) {
          retryCount = attempt;
          const backoffMs = Math.min(1000 * Math.pow(2, attempt) + Math.random() * 200, 4000);
          await new Promise((r) => setTimeout(r, backoffMs));
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 30000);

        // Resolve versioned endpoint: Sarvam native models use v1; open-weight models use v2
        const rootUrl = this.baseUrl.replace(/\/v[12]$/, '');
        const endpoint = `${rootUrl}/${modelDef.endpointVersion}/chat/completions`;

        // Reasoning headroom: sarvam-105b and glm5.3 reasoning models consume hidden reasoning tokens against max_tokens
        let requestedMaxTokens = request.maxTokens ?? 1024;
        if ((effectiveModel === 'sarvam-105b' || effectiveModel.startsWith('glm5.3')) && requestedMaxTokens < 300) {
          requestedMaxTokens = 300;
        }

        const payload: Record<string, unknown> = {
          model: effectiveModel,
          messages: request.messages,
          temperature: request.temperature ?? 0.3,
          max_tokens: Math.min(requestedMaxTokens, modelDef.maxOutputTokens),
        };
        if (request.tools && request.tools.length > 0) {
          payload.tools = request.tools;
          payload.tool_choice = request.toolChoice ?? 'auto';
        }

        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'api-subscription-key': this.apiKey,
            'Authorization': `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        clearTimeout(timeout);

        if (response.status === 429 || response.status === 503) {
          throw new Error(`Upstream rate limit or transient unavailable: ${response.status}`);
        }

        if (!response.ok) {
          const errorBody = await response.text();
          const nonRetryable =
            response.status === 400 ||
            response.status === 401 ||
            response.status === 403 ||
            response.status === 404 ||
            response.status === 422;
          const apiErr = Object.assign(
            new Error(`Sarvam Token Factory API error ${response.status}: ${errorBody}`),
            { nonRetryable },
          );
          throw apiErr;
        }

        const data = await response.json();
        const durationMs = Date.now() - startMs;

        const inputTokens = data.usage?.prompt_tokens || Math.round(JSON.stringify(request.messages).length / 4);
        const outputTokens = data.usage?.completion_tokens || 100;
        const estimatedCost =
          (inputTokens / 1000) * modelDef.inputCostPer1kTokensInr +
          (outputTokens / 1000) * modelDef.outputCostPer1kTokensInr;

        const record: TokenUsageRecord = {
          timestamp: new Date().toISOString(),
          model: effectiveModel,
          role: effectiveRole,
          inputTokens,
          outputTokens,
          durationMs,
          estimatedCostInr: estimatedCost,
          tenantId: request.tenantId,
        };
        usageRecords.push(record);

        const rawChoiceMsg = data.choices?.[0]?.message;
        const toolCalls: SarvamToolCall[] | undefined = Array.isArray(rawChoiceMsg?.tool_calls)
          ? rawChoiceMsg.tool_calls
          : undefined;

        return {
          id: data.id || `stf-${Date.now()}`,
          model: effectiveModel,
          role: effectiveRole,
          message: {
            role: 'assistant',
            content: rawChoiceMsg?.content ?? (toolCalls ? null : ''),
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
          },
          usage: {
            inputTokens,
            outputTokens,
            totalTokens: inputTokens + outputTokens,
            estimatedCostInr: Math.round(estimatedCost * 1000) / 1000,
          },
          tookMs: durationMs,
          isSimulated: false,
          retryCount,
        };
      } catch (err: any) {
        lastError = err;
        logger.warn({ message: 'Sarvam Token Factory attempt failed', attempt, error: err.message });
        if (err?.nonRetryable) {
          break;
        }
      }
    }

    // Fallback if all attempts failed: fail closed in production/staging or when strictLive is set
    if (request.strictLive || !this.allowSimulation) {
      throw new ProviderUpstreamError(lastError?.message || 'Sarvam Token Factory request failed');
    }
    logger.error({ message: 'Sarvam Token Factory failed all attempts, invoking test-only fallback', error: lastError?.message });
    return this.executeSimulationResponse(request, effectiveRole, effectiveModel, modelDef, startMs, retryCount);
  }

  private executeSimulationResponse(
    request: ChatCompletionRequest,
    role: SarvamModelRole,
    model: string,
    modelDef: SarvamModelDefinition,
    startMs: number,
    retryCount = 0
  ): ChatCompletionResponse {
    const lastMsg = request.messages[request.messages.length - 1]?.content || '';
    let responseText = `Namaste! BhojanOS Assistant here. I can assist with our authentic home kitchens, popular menus, and order tracking.`;

    if (/menu|dishes|food|hungry/i.test(lastMsg)) {
      responseText = `We have authentic South Indian thalis, Biryani, and fresh homestyle curries prepared daily by certified home chefs.`;
    } else if (/timing|hours|open/i.test(lastMsg)) {
      responseText = `Our partner home kitchens operate lunch from 11:30 AM to 3:30 PM, and dinner from 6:30 PM to 10:30 PM.`;
    } else if (/order|status|track/i.test(lastMsg)) {
      responseText = `You can check your live order milestone in the Orders tab anytime. Delivery partners provide verified location updates.`;
    }

    const durationMs = Date.now() - startMs;
    const inputTokens = Math.round(JSON.stringify(request.messages).length / 4);
    const outputTokens = Math.round(responseText.length / 4);
    const estimatedCost =
      (inputTokens / 1000) * modelDef.inputCostPer1kTokensInr +
      (outputTokens / 1000) * modelDef.outputCostPer1kTokensInr;

    const record: TokenUsageRecord = {
      timestamp: new Date().toISOString(),
      model,
      role,
      inputTokens,
      outputTokens,
      durationMs,
      estimatedCostInr: estimatedCost,
      tenantId: request.tenantId,
    };
    usageRecords.push(record);

    return {
      id: `stf-sim-${Date.now()}`,
      model,
      role,
      message: {
        role: 'assistant',
        content: responseText,
      },
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        estimatedCostInr: Math.round(estimatedCost * 1000) / 1000,
      },
      tookMs: durationMs,
      isSimulated: true,
      retryCount,
    };
  }
}

let defaultRouterInstance: SarvamModelRouter | null = null;

export function getSarvamModelRouter(): SarvamModelRouter {
  if (!defaultRouterInstance) {
    defaultRouterInstance = new SarvamModelRouter();
  }
  return defaultRouterInstance;
}
