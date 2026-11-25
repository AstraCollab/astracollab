import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { Card, Table, Badge, formatNumber } from "../components";

export default function Models() {
  const { data: byModel } = useQuery({
    queryKey: ["usage", "by-model"],
    queryFn: api.usageByModel,
  });

  const { data: byProvider } = useQuery({
    queryKey: ["usage", "by-provider"],
    queryFn: api.usageByProvider,
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-white">Models</h1>
        <p className="text-gray-500 mt-1">Usage breakdown by model and provider</p>
      </header>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card title="Model Usage" subtitle={byModel ? `${byModel.length} models` : "Loading..."}>
          <Table
            columns={[
              { key: "model", header: "Model", render: (row) => <code className="text-sm bg-gray-800 px-2 py-1 rounded">{row.model}</code> },
              { key: "provider", header: "Provider", render: (row) => <Badge variant={providerColor(row.provider)}>{row.provider}</Badge> },
              { key: "requests", header: "Requests", render: (row) => row.requests.toLocaleString(), align: "right" },
              { key: "totalTokens", header: "Total Tokens", render: (row) => formatNumber(row.totalTokens), align: "right" },
              { key: "inputTokens", header: "Input", render: (row) => formatNumber(row.inputTokens), align: "right" },
              { key: "outputTokens", header: "Output", render: (row) => formatNumber(row.outputTokens), align: "right" },
              { key: "totalCostUsd", header: "Cost", render: (row) => `$${row.totalCostUsd.toFixed(6)}`, align: "right" },
              { key: "avgLatencyMs", header: "Avg Latency", render: (row) => `${row.avgLatencyMs}ms`, align: "right" },
            ]}
            data={byModel ?? []}
          />
        </Card>

        <Card title="Provider Summary" subtitle={byProvider ? `${byProvider.length} providers` : "Loading..."}>
          <Table
            columns={[
              { key: "provider", header: "Provider", render: (row) => (
                <div className="flex items-center gap-2">
                  <Badge variant={providerColor(row.provider)}>{row.provider}</Badge>
                </div>
              )},
              { key: "requests", header: "Requests", render: (row) => row.requests.toLocaleString(), align: "right" },
              { key: "totalTokens", header: "Total Tokens", render: (row) => formatNumber(row.totalTokens), align: "right" },
              { key: "totalCostUsd", header: "Total Cost", render: (row) => `$${row.totalCostUsd.toFixed(6)}`, align: "right" },
            ]}
            data={byProvider ?? []}
          />
        </Card>
      </div>

      {byModel && byModel.length > 0 && (
        <Card title="Model Comparison" subtitle="Token distribution">
          <div className="space-y-3">
            {byModel.slice(0, 10).map((m) => (
              <ModelBar key={m.model} model={m} maxTokens={byModel[0]?.totalTokens ?? 1} />
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

function ModelBar({ model, maxTokens }: { model: { model: string; totalTokens: number; totalCostUsd: number }; maxTokens: number }) {
  const width = maxTokens > 0 ? (model.totalTokens / maxTokens) * 100 : 0;
  return (
    <div className="p-3 bg-gray-800/50 rounded-lg">
      <div className="flex items-center justify-between mb-2">
        <div className="flex-1 min-w-0">
          <p className="font-medium truncate">{model.model}</p>
        </div>
        <div className="text-right ml-4 text-sm">
          <p className="text-emerald-400">${model.totalCostUsd.toFixed(4)}</p>
          <p className="text-gray-500">{formatNumber(model.totalTokens)} tokens</p>
        </div>
      </div>
      <div className="h-2 bg-gray-700 rounded-full overflow-hidden">
        <div
          className="h-full bg-emerald-500 rounded-full transition-all duration-500"
          style={{ width: `${width}%` }}
        />
      </div>
    </div>
  );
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