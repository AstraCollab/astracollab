# nah-gateway

The nah Gateway: a proxy service for LLM calls with token tracking, cost analytics, and admin dashboard. Like LiteLLM but built for nah.

## Features

- **LLM Proxy**: Forward requests to OpenAI, Anthropic, Google, Azure, and other providers
- **Token Tracking**: Automatic tracking of input/output tokens via AI SDK callbacks
- **Cost Analytics**: Real-time cost estimation based on model pricing
- **Admin Dashboard**: React-based dashboard for monitoring usage, costs, and performance
- **Multi-client Support**: Track usage across multiple applications/clients
- **SQLite Storage**: Lightweight, file-based storage with WAL mode
- **Server-Sent Events**: Real-time updates in the dashboard

## Installation

```bash
pnpm add nah-gateway
```

## Quick Start

### 1. Start the Gateway

```bash
# With API keys configured
export OPENAI_API_KEY=sk-...
export ANTHROPIC_API_KEY=sk-...
export NAH_GATEWAY_TOKEN=your-secret-token

nah-gateway
```

This starts:
- **API Server** at `http://127.0.0.1:4113` - REST API for dashboard and usage data
- **Proxy Server** at `http://127.0.0.1:4114` - LLM proxy for forwarding requests
- **Dashboard** at `http://127.0.0.1:4113` - Web UI for monitoring

### 2. Use the Proxy

Configure your AI SDK client to use the gateway:

```typescript
import { createOpenAI } from "@ai-sdk/openai";

const openai = createOpenAI({
  baseURL: "http://127.0.0.1:4114/v1",
  apiKey: "gateway", // Any value, auth is via NAH_GATEWAY_TOKEN
  headers: {
    "x-gateway-target": "openai", // Target provider
    "Authorization": "Bearer your-gateway-token",
  },
});

// Use normally - all calls are tracked
const result = await generateText({
  model: openai("gpt-4o"),
  prompt: "Hello!",
});
```

### 3. Track Usage in Your Code (AI SDK v7)

Use the built-in callbacks for automatic token tracking:

```typescript
import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";

const result = await generateText({
  model: openai("gpt-4o"),
  prompt: "Hello!",
  onFinish: (event) => {
    console.log("Tokens:", event.usage);
    // { inputTokens, outputTokens, totalTokens, ... }
  },
});
```

## Configuration

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `NAH_GATEWAY_PORT` | API server port | `4113` |
| `NAH_GATEWAY_HOST` | API server host | `127.0.0.1` |
| `NAH_GATEWAY_PROXY_PORT` | Proxy server port | `4114` |
| `NAH_GATEWAY_PROXY_HOST` | Proxy server host | `127.0.0.1` |
| `NAH_GATEWAY_TOKEN` | Auth token for API access | (required for remote access) |
| `NAH_GATEWAY_DB` | Database path | `~/.nah/gateway.db` |
| `OPENAI_API_KEY` | OpenAI API key | - |
| `ANTHROPIC_API_KEY` | Anthropic API key | - |
| `GOOGLE_API_KEY` | Google API key | - |
| `AZURE_OPENAI_API_KEY` | Azure OpenAI API key | - |
| `AZURE_OPENAI_ENDPOINT` | Azure OpenAI endpoint | - |

### Proxy Targets

The proxy routes requests based on the `x-gateway-target` header:

- `openai` → OpenAI API
- `anthropic` → Anthropic API
- `google` → Google Generative AI API
- `azure` → Azure OpenAI API

## Dashboard

The dashboard provides:

- **Overview**: Real-time stats, usage charts, cost trends
- **Usage**: Detailed request logs with filtering
- **Clients**: Connected applications and their status
- **Models**: Usage breakdown by model and provider
- **Settings**: Configuration, API endpoints, environment status

Access at `http://127.0.0.1:4113` (or your configured host/port).

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Health check |
| GET | `/api/info` | Gateway information |
| GET | `/api/overview` | Usage overview with optional time series |
| GET | `/api/usage` | List usage records with filters |
| GET | `/api/usage/summary` | Aggregated usage statistics |
| GET | `/api/usage/by-model` | Usage grouped by model |
| GET | `/api/usage/by-provider` | Usage grouped by provider |
| GET | `/api/usage/by-client` | Usage grouped by client |
| GET | `/api/clients` | List connected clients |
| POST | `/api/clients` | Register a new client |
| GET | `/api/stream` | Server-sent events stream |

## Architecture

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  Your App   │────▶│  nah-gateway │────▶│  LLM Provider │
│  (AI SDK)   │     │   (Proxy)    │     │  (OpenAI, etc)│
└─────────────┘     └──────┬──────┘     └─────────────┘
                           │
                    ┌──────▼──────┐
                    │   SQLite    │
                    │  (Metrics)  │
                    └──────┬──────┘
                           │
                    ┌──────▼──────┐
                    │  Dashboard  │
                    │   (React)   │
                    └─────────────┘
```

## Token Tracking

The gateway uses AI SDK v7's built-in callbacks for zero-dependency token tracking:

- `onFinish` - Called when generation completes with full usage data
- `onLanguageModelCallEnd` - Called after each model call

This provides accurate token counts without requiring OpenTelemetry or external instrumentation.

## Cost Estimation

Costs are estimated using a built-in pricing table. For production use, configure custom pricing:

```typescript
import { calculateCost, DEFAULT_MODEL_PRICING } from "nah-gateway";

const cost = calculateCost("gpt-4o", 1000, 500, {
  ...DEFAULT_MODEL_PRICING,
  "gpt-4o": { input: 5, output: 15 }, // Custom pricing per 1M tokens
});
```

## Development

```bash
# Install dependencies
pnpm install

# Build UI and CLI
pnpm build

# Development mode (UI with hot reload)
pnpm dev

# Run tests
pnpm test

# Type checking
pnpm lint
```

## License

MIT