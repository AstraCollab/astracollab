import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { URL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import type { GatewayStore } from "./store.js";

export type ProxyTarget = {
  name: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
};

export type ProxyServerOptions = {
  store: GatewayStore;
  port: number;
  host: string;
  targets: Record<string, ProxyTarget>;
  defaultTarget?: string;
  token?: string;
};

const PROVIDER_HEADERS: Record<string, string> = {
  openai: "authorization",
  anthropic: "x-api-key",
  google: "x-goog-api-key",
  azure: "api-key",
};

/**
 * Creates an HTTP proxy server that forwards requests to LLM providers
 * while tracking usage via the gateway store.
 */
export function createProxyServer(options: ProxyServerOptions) {
  const { store, targets, defaultTarget, token } = options;

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    // Health check
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "nah-gateway-proxy" }));
      return;
    }

    // Auth check
    if (token) {
      const supplied =
        req.headers.authorization?.replace(/^Bearer\s+/i, "") ??
        url.searchParams.get("token") ??
        "";
      const ok =
        supplied.length === token.length &&
        createHash("sha256").update(supplied).digest("hex") ===
          createHash("sha256").update(token).digest("hex");
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
    }

    // Determine target from path or header
    const targetName =
      req.headers["x-gateway-target"] as string ??
      url.searchParams.get("target") ??
      defaultTarget;

    if (!targetName || !targets[targetName]) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: `Unknown target: ${targetName}. Available: ${Object.keys(targets).join(", ")}`,
        }),
      );
      return;
    }

    const target = targets[targetName];
    const targetUrl = new URL(url.pathname + url.search, target.baseUrl);

    // Prepare headers
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...target.headers,
    };

    // Forward authorization
    if (target.apiKey) {
      const authHeader = PROVIDER_HEADERS[targetName] ?? "authorization";
      if (authHeader === "authorization") {
        headers["authorization"] = `Bearer ${target.apiKey}`;
      } else {
        headers[authHeader] = target.apiKey;
      }
    } else if (req.headers.authorization) {
      headers["authorization"] = req.headers.authorization;
    }

    // Copy other relevant headers
    for (const [key, value] of Object.entries(req.headers)) {
      if (
        key.startsWith("x-") ||
        key === "accept" ||
        key === "user-agent" ||
        key === "anthropic-version" ||
        key === "anthropic-beta"
      ) {
        if (value) headers[key] = Array.isArray(value) ? value[0] : value;
      }
    }

    // Read body
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks);

    const startTime = Date.now();
    const requestId = `req_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    // Determine client ID from header or generate
    const clientId = (req.headers["x-gateway-client"] as string) ?? `anon_${requestId}`;
    const clientName = (req.headers["x-gateway-client-name"] as string) ?? "anonymous";
    const model = (req.headers["x-gateway-model"] as string) ?? "unknown";

    try {
      // Forward request
      const response = await fetch(targetUrl.toString(), {
        method: req.method,
        headers,
        body: body.length > 0 ? body : undefined,
        signal: AbortSignal.timeout(300_000),
      });

      // Read response
      const responseBody = await response.arrayBuffer();
      const responseBuffer = Buffer.from(responseBody);

      // Copy response headers
      for (const [key, value] of response.headers.entries()) {
        if (!key.startsWith("content-encoding")) {
          res.setHeader(key, value);
        }
      }

      res.writeHead(response.status);
      res.end(responseBuffer);

      // Track usage from response
      await trackUsageFromResponse({
        store,
        clientId,
        clientName,
        model,
        provider: targetName,
        requestId,
        startTime,
        responseStatus: response.status,
        responseBody: responseBuffer,
        requestBody: body,
      });
    } catch (error) {
      const latencyMs = Date.now() - startTime;
      store.recordUsage({
        clientId,
        model,
        provider: targetName,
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
      });

      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "proxy_error",
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      } else {
        res.end();
      }
    }
  });
}

interface TrackUsageOptions {
  store: GatewayStore;
  clientId: string;
  clientName: string;
  model: string;
  provider: string;
  requestId: string;
  startTime: number;
  responseStatus: number;
  responseBody: Buffer;
  requestBody: Buffer;
}

async function trackUsageFromResponse(options: TrackUsageOptions) {
  const {
    store,
    clientId,
    clientName,
    model,
    provider,
    requestId,
    startTime,
    responseStatus,
    responseBody,
    requestBody,
  } = options;

  const latencyMs = Date.now() - startTime;

  try {
    const responseText = responseBody.toString("utf8");
    const requestText = requestBody.toString("utf8");

    // Try to parse usage from response
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;

    try {
      const responseJson = JSON.parse(responseText);

      // OpenAI format
      if (responseJson.usage) {
        inputTokens = responseJson.usage.prompt_tokens ?? 0;
        outputTokens = responseJson.usage.completion_tokens ?? 0;
        totalTokens = responseJson.usage.total_tokens ?? inputTokens + outputTokens;
      }
      // Anthropic format
      else if (responseJson.usage) {
        inputTokens = responseJson.usage.input_tokens ?? 0;
        outputTokens = responseJson.usage.output_tokens ?? 0;
        totalTokens = inputTokens + outputTokens;
      }
      // Google format
      else if (responseJson.usageMetadata) {
        inputTokens = responseJson.usageMetadata.promptTokenCount ?? 0;
        outputTokens = responseJson.usageMetadata.candidatesTokenCount ?? 0;
        totalTokens = responseJson.usageMetadata.totalTokenCount ?? inputTokens + outputTokens;
      }
    } catch {
      // Response might not be JSON (e.g., streaming)
    }

    // Estimate cost
    const costUsd = estimateCost(model, provider, inputTokens, outputTokens);

    store.recordUsage({
      clientId,
      model,
      provider,
      inputTokens,
      outputTokens,
      totalTokens,
      costUsd,
      latencyMs,
      timestamp: Date.now(),
      requestId,
      metadata: {
        status: responseStatus,
        requestSize: requestBody.length,
        responseSize: responseBody.length,
      },
    });
  } catch (error) {
    // Failed to track, log but don't fail the request
    console.warn("Failed to track usage:", error);
  }
}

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
 * Helper to create a proxy server from environment variables
 */
export function createProxyServerFromEnv(store: GatewayStore) {
  const targets: Record<string, ProxyTarget> = {};

  // OpenAI
  if (process.env.OPENAI_API_KEY) {
    targets.openai = {
      name: "openai",
      baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
      apiKey: process.env.OPENAI_API_KEY,
    };
  }

  // Anthropic
  if (process.env.ANTHROPIC_API_KEY) {
    targets.anthropic = {
      name: "anthropic",
      baseUrl: process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com/v1",
      apiKey: process.env.ANTHROPIC_API_KEY,
      headers: { "anthropic-version": "2023-06-01" },
    };
  }

  // Google
  if (process.env.GOOGLE_API_KEY) {
    targets.google = {
      name: "google",
      baseUrl: process.env.GOOGLE_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta",
      apiKey: process.env.GOOGLE_API_KEY,
    };
  }

  // Azure OpenAI
  if (process.env.AZURE_OPENAI_API_KEY && process.env.AZURE_OPENAI_ENDPOINT) {
    targets.azure = {
      name: "azure",
      baseUrl: process.env.AZURE_OPENAI_ENDPOINT,
      apiKey: process.env.AZURE_OPENAI_API_KEY,
    };
  }

  const port = Number(process.env.NAH_GATEWAY_PROXY_PORT ?? 4114);
  const host = process.env.NAH_GATEWAY_PROXY_HOST ?? "127.0.0.1";
  const token = process.env.NAH_GATEWAY_TOKEN;
  const defaultTarget = process.env.NAH_GATEWAY_DEFAULT_TARGET;

  return createProxyServer({ store, port, host, targets, defaultTarget, token });
}