import type { LanguageModel } from "ai";
import type { GatewayStore, UsageRecord } from "./store.js";
import { randomUUID } from "node:crypto";

export type ProxyConfig = {
  store: GatewayStore;
  clientId: string;
  clientName: string;
  model: string;
  provider: string;
};

/**
 * Wraps a language model's doGenerate method to track token usage.
 * Returns a new model with wrapped doGenerate.
 */
export function wrapModelDoGenerate(
  model: LanguageModel,
  config: ProxyConfig,
): LanguageModel {
  const { store, clientId, clientName, model: modelName, provider } = config;

  const baseModel = model as unknown as {
    doGenerate: (options: {
      onFinish?: (event: {
        usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
        finishReason?: string;
        response?: { headers?: Iterable<[string, string]> };
      }) => void;
    } & Record<string, unknown>) => Promise<unknown>;
  };

  const wrapped = Object.assign({}, model, {
    doGenerate: async (options: {
      onFinish?: (event: {
        usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
        finishReason?: string;
        response?: { headers?: Iterable<[string, string]> };
      }) => void;
    } & Record<string, unknown>) => {
      const startTime = Date.now();
      const requestId = generateRequestId();

      try {
        const result = await baseModel.doGenerate({
          ...options,
          onFinish: async (event) => {
            const latencyMs = Date.now() - startTime;
            const usage = event.usage;

            if (usage) {
              const inputTokens = usage.inputTokens ?? 0;
              const outputTokens = usage.outputTokens ?? 0;
              const totalTokens = usage.totalTokens ?? inputTokens + outputTokens;

              const costUsd = estimateCost(modelName, provider, inputTokens, outputTokens);

              const record: UsageRecord = {
                id: generateUsageId(),
                clientId,
                model: modelName,
                provider,
                inputTokens,
                outputTokens,
                totalTokens,
                costUsd,
                latencyMs,
                timestamp: Date.now(),
                requestId,
                metadata: {
                  finishReason: event.finishReason,
                  ...(event.response?.headers ? { headers: Object.fromEntries(event.response.headers) } : {}),
                },
              };

              store.recordUsage(record);
            }

            if (options.onFinish) {
              await options.onFinish(event);
            }
          },
        });

        return result;
      } catch (error) {
        const latencyMs = Date.now() - startTime;
        const record: UsageRecord = {
          id: generateUsageId(),
          clientId,
          model: modelName,
          provider,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          latencyMs,
          timestamp: Date.now(),
          requestId,
          metadata: {
            error: error instanceof Error ? error.message : String(error),
            finishReason: "error",
          },
        };
        store.recordUsage(record);
        throw error;
      }
    },
  });
  return wrapped;
}

/**
 * Wraps a language model's doStream method to track token usage.
 */
export function wrapModelDoStream(
  model: LanguageModel,
  config: ProxyConfig,
): LanguageModel {
  const { store, clientId, clientName, model: modelName, provider } = config;

  const baseModel = model as unknown as {
    doStream: (options: {
      onFinish?: (event: {
        usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
        finishReason?: string;
        response?: { headers?: Iterable<[string, string]> };
      }) => void;
    } & Record<string, unknown>) => Promise<unknown>;
  };

  const wrapped = Object.assign({}, model, {
    doStream: async (options: {
      onFinish?: (event: {
        usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
        finishReason?: string;
        response?: { headers?: Iterable<[string, string]> };
      }) => void;
    } & Record<string, unknown>) => {
      const startTime = Date.now();
      const requestId = generateRequestId();
      let inputTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      let finishReason: string | undefined;

      try {
        const stream = await baseModel.doStream({
          ...options,
          onFinish: async (event) => {
            const latencyMs = Date.now() - startTime;
            const usage = event.usage;

            if (usage) {
              inputTokens = usage.inputTokens ?? 0;
              outputTokens = usage.outputTokens ?? 0;
              totalTokens = usage.totalTokens ?? inputTokens + outputTokens;
            }
            finishReason = event.finishReason;

            const costUsd = estimateCost(modelName, provider, inputTokens, outputTokens);

            const record: UsageRecord = {
              id: generateUsageId(),
              clientId,
              model: modelName,
              provider,
              inputTokens,
              outputTokens,
              totalTokens,
              costUsd,
              latencyMs,
              timestamp: Date.now(),
              requestId,
              metadata: {
                finishReason,
                ...(event.response?.headers ? { headers: Object.fromEntries(event.response.headers) } : {}),
              },
            };

            store.recordUsage(record);

            if (options.onFinish) {
              await options.onFinish(event);
            }
          },
        });

        return stream;
      } catch (error) {
        const latencyMs = Date.now() - startTime;
        const record: UsageRecord = {
          id: generateUsageId(),
          clientId,
          model: modelName,
          provider,
          inputTokens,
          outputTokens,
          totalTokens,
          costUsd: 0,
          latencyMs,
          timestamp: Date.now(),
          requestId,
          metadata: {
            error: error instanceof Error ? error.message : String(error),
            finishReason: "error",
          },
        };
        store.recordUsage(record);
        throw error;
      }
    },
  });
  return wrapped;
}

/**
 * Wraps both doGenerate and doStream for full tracking.
 */
export function wrapModel(
  model: LanguageModel,
  config: ProxyConfig,
): LanguageModel {
  const withGenerate = wrapModelDoGenerate(model, config);
  return wrapModelDoStream(withGenerate, config);
}

// Use the imported randomUUID directly
const generateRequestId = () => `req_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const generateUsageId = () => `u_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const generateClientId = () => `c_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

/**
 * Estimates cost based on model and provider.
 */
function estimateCost(
  model: string,
  provider: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const pricing: Record<string, { input: number; output: number }> = {
    "gpt-6-astra": { input: 15, output: 60 },
    "gpt-6.1-sol": { input: 15, output: 60 },
    "gpt-5.5": { input: 10, output: 30 },
    "gpt-5": { input: 5, output: 15 },
    "gpt-4o": { input: 5, output: 15 },
    "gpt-4o-mini": { input: 0.15, output: 0.6 },
    "o3": { input: 15, output: 60 },
    "o3-mini": { input: 3, output: 12 },
    "claude-opus-5.5": { input: 15, output: 75 },
    "claude-sonnet-4": { input: 3, output: 15 },
    "claude-haiku-3.5": { input: 0.25, output: 1.25 },
    "gemini-3.8-flash": { input: 0.075, output: 0.3 },
    "gemini-3.5-pro": { input: 1.25, output: 5 },
  };

  const modelPricing = pricing[model] ?? pricing[model.split(":").pop() ?? ""] ?? { input: 0, output: 0 };
  const inputCost = (inputTokens / 1_000_000) * modelPricing.input;
  const outputCost = (outputTokens / 1_000_000) * modelPricing.output;
  return Number((inputCost + outputCost).toFixed(6));
}

/**
 * Creates a proxy handler for the AI SDK.
 */
export function createGatewayProxy(
  config: ProxyConfig,
) {
  return {
    wrapModel<T extends LanguageModel>(model: T): T {
      return wrapModel(model, config) as T;
    },

    async generateText<P extends Record<string, unknown>>(
      originalGenerate: (params: P) => Promise<unknown>,
      params: P,
    ) {
      return originalGenerate(params);
    },
  };
}

/**
 * Configuration for model pricing
 */
export type ModelPricing = {
  input: number; // per 1M tokens
  output: number; // per 1M tokens
};

export const DEFAULT_MODEL_PRICING: Record<string, ModelPricing> = {
  "gpt-6-astra": { input: 15, output: 60 },
  "gpt-6.1-sol": { input: 15, output: 60 },
  "gpt-5.5": { input: 10, output: 30 },
  "gpt-5": { input: 5, output: 15 },
  "gpt-4o": { input: 5, output: 15 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "o3": { input: 15, output: 60 },
  "o3-mini": { input: 3, output: 12 },
  "claude-opus-5.5": { input: 15, output: 75 },
  "claude-sonnet-4": { input: 3, output: 15 },
  "claude-haiku-3.5": { input: 0.25, output: 1.25 },
  "gemini-3.8-flash": { input: 0.075, output: 0.3 },
  "gemini-3.5-pro": { input: 1.25, output: 5 },
};

/**
 * Calculates cost for a given model and token usage
 */
export function calculateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  pricing: Record<string, ModelPricing> = DEFAULT_MODEL_PRICING,
): number {
  const modelPricing = pricing[model] ?? pricing[model.split(":").pop() ?? ""] ?? { input: 0, output: 0 };
  const inputCost = (inputTokens / 1_000_000) * modelPricing.input;
  const outputCost = (outputTokens / 1_000_000) * modelPricing.output;
  return Number((inputCost + outputCost).toFixed(6));
}