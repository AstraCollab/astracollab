const API_BASE = "/api";

async function fetchJson<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { "content-type": "application/json", ...options?.headers },
    ...options,
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(error.error ?? `HTTP ${res.status}`);
  }
  return res.json();
}

export const api = {
  health: () => fetchJson<{ ok: boolean; service: string }>("/health"),

  info: () => fetchJson<{
    service: string;
    version: string;
    cwd: string;
    token: boolean;
  }>("/info"),

  overview: (params?: { clientId?: string; cwd?: string; buckets?: number }) =>
    fetchJson<{
      traces: number;
      errors: number;
      costUsd: number;
      inputTokens: number;
      outputTokens: number;
      medianDurationMs: number;
      timeseries?: Array<{
        t: number;
        requests: number;
        totalTokens: number;
        totalCostUsd: number;
      }>;
    }>("/overview?" + new URLSearchParams(params as Record<string, string>)),

  listClients: (params?: { cwd?: string }) =>
    fetchJson<Array<{
      id: string;
      name: string;
      cwd: string;
      model: string | null;
      provider: string | null;
      status: "connected" | "idle" | "disconnected";
      startedAt: number;
      lastSeenAt: number;
      metadata: Record<string, unknown>;
    }>>("/clients?" + new URLSearchParams(params as Record<string, string>)),

  getClient: (id: string) =>
    fetchJson<{
      id: string;
      name: string;
      cwd: string;
      model: string | null;
      provider: string | null;
      status: "connected" | "idle" | "disconnected";
      startedAt: number;
      lastSeenAt: number;
      metadata: Record<string, unknown>;
    } | null>(`/clients/${id}`),

  listClientLogs: (id: string, limit = 500) =>
    fetchJson<Array<{
      seq: number;
      at: number;
      stream: "stdout" | "stderr" | "system";
      text: string;
    }>>(`/clients/${id}/logs?limit=${limit}`),

  listUsage: (params?: {
    limit?: number;
    clientId?: string;
    model?: string;
    provider?: string;
    since?: number;
    until?: number;
  }) =>
    fetchJson<Array<{
      id: string;
      clientId: string;
      model: string;
      provider: string;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
      latencyMs: number;
      timestamp: number;
      requestId: string;
      metadata: Record<string, unknown>;
    }>>("/usage?" + new URLSearchParams(params as Record<string, string>)),

  usageSummary: (params?: { clientId?: string; cwd?: string }) =>
    fetchJson<{
      requests: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      totalCostUsd: number;
      avgLatencyMs: number;
    }>("/usage/summary?" + new URLSearchParams(params as Record<string, string>)),

  usageByModel: (params?: { clientId?: string; cwd?: string }) =>
    fetchJson<Array<{
      model: string;
      requests: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      totalCostUsd: number;
      avgLatencyMs: number;
    }>>("/usage/by-model?" + new URLSearchParams(params as Record<string, string>)),

  usageByProvider: (params?: { clientId?: string; cwd?: string }) =>
    fetchJson<Array<{
      provider: string;
      requests: number;
      totalTokens: number;
      totalCostUsd: number;
    }>>("/usage/by-provider?" + new URLSearchParams(params as Record<string, string>)),

  usageByClient: (params?: { cwd?: string }) =>
    fetchJson<Array<{
      clientId: string;
      clientName: string;
      requests: number;
      totalTokens: number;
      totalCostUsd: number;
      lastRequestAt: number;
    }>>("/usage/by-client?" + new URLSearchParams(params as Record<string, string>)),
};