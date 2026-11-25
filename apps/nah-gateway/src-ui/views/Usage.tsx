import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { Card, Table, Badge, TimeRangeSelector } from "../components";

export default function Usage() {
  const [filters, setFilters] = useState({
    limit: 100,
    clientId: "",
    model: "",
    provider: "",
    since: "",
    until: "",
  });

  const { data: usage, isLoading } = useQuery({
    queryKey: ["usage", "list", filters],
    queryFn: () => api.listUsage(filters),
  });

  const { data: summary } = useQuery({
    queryKey: ["usage", "summary", filters],
    queryFn: () => api.usageSummary(filters),
  });

  const { data: byModel } = useQuery({
    queryKey: ["usage", "by-model", filters],
    queryFn: () => api.usageByModel(filters),
  });

  const { data: byProvider } = useQuery({
    queryKey: ["usage", "by-provider", filters],
    queryFn: () => api.usageByProvider(filters),
  });

  return (
    <div className="space-y-6">
      <header className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Usage Details</h1>
          <p className="text-gray-500 mt-1">Detailed breakdown of all LLM requests</p>
        </div>
        <TimeRangeSelector
          since={filters.since}
          until={filters.until}
          onChange={(v) => setFilters((f) => ({ ...f, since: v.since, until: v.until }))}
        />
      </header>

      {summary && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard label="Requests" value={summary.requests.toLocaleString()} />
          <StatCard label="Total Tokens" value={formatNumber(summary.totalTokens)} subValue={`${formatNumber(summary.inputTokens)} in / ${formatNumber(summary.outputTokens)} out`} />
          <StatCard label="Total Cost" value={`$${summary.totalCostUsd.toFixed(4)}`} />
          <StatCard label="Avg Latency" value={`${summary.avgLatencyMs}ms`} />
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Card title="Filters" className="lg:col-span-1">
          <div className="space-y-4">
            <div>
              <label className="block text-xs text-gray-500 mb-1">Client ID</label>
              <input
                type="text"
                value={filters.clientId}
                onChange={(e) => setFilters((f) => ({ ...f, clientId: e.target.value }))}
                placeholder="Filter by client..."
                className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white placeholder-gray-500 focus:border-emerald-400 focus:outline-none focus:ring-1 focus:ring-emerald-400"
              />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Model</label>
              <input
                type="text"
                value={filters.model}
                onChange={(e) => setFilters((f) => ({ ...f, model: e.target.value }))}
                placeholder="Filter by model..."
                className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white placeholder-gray-500 focus:border-emerald-400 focus:outline-none focus:ring-1 focus:ring-emerald-400"
              />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Provider</label>
              <input
                type="text"
                value={filters.provider}
                onChange={(e) => setFilters((f) => ({ ...f, provider: e.target.value }))}
                placeholder="Filter by provider..."
                className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white placeholder-gray-500 focus:border-emerald-400 focus:outline-none focus:ring-1 focus:ring-emerald-400"
              />
            </div>
            <div className="pt-4 border-t border-gray-700">
              <button
                onClick={() => setFilters({ limit: 100, clientId: "", model: "", provider: "", since: "", until: "" })}
                className="w-full px-3 py-2 text-sm text-gray-400 hover:text-white transition-colors"
              >
                Clear all filters
              </button>
            </div>
          </div>
        </Card>

        <Card title="By Model" className="lg:col-span-1">
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {byModel?.map((m) => (
              <div key={m.model} className="p-3 bg-gray-800/50 rounded-lg">
                <p className="font-medium truncate">{m.model}</p>
                <div className="flex items-center justify-between text-xs text-gray-500 mt-1">
                  <span>{m.requests} req</span>
                  <span>{formatNumber(m.totalTokens)} tok</span>
                  <span className="text-emerald-400">${m.totalCostUsd.toFixed(4)}</span>
                </div>
              </div>
            ))}
            {!byModel?.length && <p className="text-gray-500 text-center py-8">No data</p>}
          </div>
        </Card>

        <Card title="By Provider" className="lg:col-span-1">
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {byProvider?.map((p) => (
              <div key={p.provider} className="p-3 bg-gray-800/50 rounded-lg">
                <p className="font-medium capitalize">{p.provider}</p>
                <div className="flex items-center justify-between text-xs text-gray-500 mt-1">
                  <span>{p.requests} req</span>
                  <span>{formatNumber(p.totalTokens)} tok</span>
                  <span className="text-emerald-400">${p.totalCostUsd.toFixed(4)}</span>
                </div>
              </div>
            ))}
            {!byProvider?.length && <p className="text-gray-500 text-center py-8">No data</p>}
          </div>
        </Card>
      </div>

      <Card title="Recent Requests" subtitle={usage ? `${usage.length} requests` : "Loading..."}>
        {isLoading ? (
          <div className="flex justify-center py-8">Loading...</div>
        ) : (
          <Table
            columns={[
              { key: "timestamp", header: "Time", render: (row) => formatTime(row.timestamp) },
              { key: "clientId", header: "Client", render: (row) => row.clientId.slice(0, 12) + "..." },
              { key: "model", header: "Model" },
              { key: "provider", header: "Provider", render: (row) => <Badge variant={providerColor(row.provider)}>{row.provider}</Badge> },
              { key: "inputTokens", header: "In Tokens", render: (row) => formatNumber(row.inputTokens), align: "right" },
              { key: "outputTokens", header: "Out Tokens", render: (row) => formatNumber(row.outputTokens), align: "right" },
              { key: "costUsd", header: "Cost", render: (row) => `$${row.costUsd.toFixed(6)}`, align: "right" },
              { key: "latencyMs", header: "Latency", render: (row) => `${row.latencyMs}ms`, align: "right" },
              { key: "requestId", header: "Request ID", render: (row) => row.requestId },
            ]}
            data={usage ?? []}
          />
        )}
      </Card>
    </div>
  );
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return n.toString();
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString();
}

function providerColor(provider: string): "default" | "emerald" | "amber" | "blue" | "purple" | "red" {
  const colors: Record<string, "default" | "emerald" | "amber" | "blue" | "purple" | "red"> = {
    openai: "emerald",
    anthropic: "amber",
    google: "blue",
    azure: "purple",
    bedrock: "purple",
  };
  return colors[provider] ?? "default";
}

function StatCard({ label, value, subValue }: { label: string; value: string; subValue?: string }) {
  return (
    <div className="p-4 bg-gray-900 border border-gray-700 rounded-xl">
      <p className="text-xs text-gray-500 uppercase tracking-wider">{label}</p>
      <p className="text-2xl font-bold text-white mt-1">{value}</p>
      {subValue && <p className="text-xs text-gray-500 mt-1">{subValue}</p>}
    </div>
  );
}