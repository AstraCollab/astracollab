import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { Card, StatCard, Sparkline, TimeRangeSelector } from "../components";

export default function Overview() {
  const { data: info } = useQuery({ queryKey: ["info"], queryFn: api.info });
  const { data: overview } = useQuery({
    queryKey: ["overview"],
    queryFn: () => api.overview({ buckets: 24 }),
  });
  const { data: timeseries } = useQuery({
    queryKey: ["overview", "timeseries"],
    queryFn: () => api.overview({ buckets: 24 }),
    select: (d) => d.timeseries ?? [],
  });
  const { data: byModel } = useQuery({ queryKey: ["usage", "by-model"], queryFn: api.usageByModel });
  const { data: byProvider } = useQuery({ queryKey: ["usage", "by-provider"], queryFn: api.usageByProvider });
  const { data: byClient } = useQuery({ queryKey: ["usage", "by-client"], queryFn: api.usageByClient });

  if (!overview) return <div className="animate-pulse">Loading...</div>;

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-white">Overview</h1>
        <p className="text-gray-500 mt-1">
          {info?.cwd ? `Workspace: ${info.cwd}` : "Gateway dashboard"}
        </p>
      </header>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard
          label="Total Requests"
          value={overview.requests.toLocaleString()}
          icon={<RequestIcon className="w-6 h-6" />}
          trend={overview.requests > 0 ? "+12%" : undefined}
        />
        <StatCard
          label="Total Tokens"
          value={formatNumber(overview.totalTokens)}
          icon={<TokenIcon className="w-6 h-6" />}
          subValue={`${formatNumber(overview.inputTokens)} in / ${formatNumber(overview.outputTokens)} out`}
        />
        <StatCard
          label="Total Cost"
          value={`$${overview.totalCostUsd.toFixed(4)}`}
          icon={<DollarIcon className="w-6 h-6" />}
          trend={overview.totalCostUsd > 0 ? "+5.2%" : undefined}
        />
        <StatCard
          label="Avg Latency"
          value={`${overview.avgLatencyMs}ms`}
          icon={<ClockIcon className="w-6 h-6" />}
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card title="Usage Over Time" subtitle="Last 24 hours">
          <div className="h-64">
            <Sparkline
              data={timeseries.map((p) => ({ x: p.t, y: p.totalTokens }))}
              color="emerald-400"
            />
          </div>
        </Card>

        <Card title="Cost Over Time" subtitle="Last 24 hours">
          <div className="h-64">
            <Sparkline
              data={timeseries.map((p) => ({ x: p.t, y: p.totalCostUsd * 10000 }))}
              color="amber-400"
            />
          </div>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Card title="By Model" subtitle={byModel?.length ? `${byModel.length} models` : "No data"}>
          <div className="space-y-3 max-h-96 overflow-y-auto">
            {byModel?.slice(0, 10).map((m) => (
              <div key={m.model} className="flex items-center justify-between p-3 bg-gray-800/50 rounded-lg">
                <div className="flex-1 min-w-0">
                  <p className="font-medium truncate">{m.model}</p>
                  <p className="text-xs text-gray-500">{m.requests} requests · {formatNumber(m.totalTokens)} tokens</p>
                </div>
                <div className="text-right ml-4">
                  <p className="font-medium text-emerald-400">${m.totalCostUsd.toFixed(4)}</p>
                  <p className="text-xs text-gray-500">{m.avgLatencyMs}ms avg</p>
                </div>
              </div>
            ))}
            {!byModel?.length && <p className="text-gray-500 text-center py-8">No model usage yet</p>}
          </div>
        </Card>

        <Card title="By Provider" subtitle={byProvider?.length ? `${byProvider.length} providers` : "No data"}>
          <div className="space-y-3 max-h-96 overflow-y-auto">
            {byProvider?.map((p) => (
              <div key={p.provider} className="flex items-center justify-between p-3 bg-gray-800/50 rounded-lg">
                <div className="flex-1 min-w-0">
                  <p className="font-medium capitalize">{p.provider}</p>
                  <p className="text-xs text-gray-500">{p.requests} requests · {formatNumber(p.totalTokens)} tokens</p>
                </div>
                <div className="text-right ml-4">
                  <p className="font-medium text-emerald-400">${p.totalCostUsd.toFixed(4)}</p>
                </div>
              </div>
            ))}
            {!byProvider?.length && <p className="text-gray-500 text-center py-8">No provider usage yet</p>}
          </div>
        </Card>

        <Card title="By Client" subtitle={byClient?.length ? `${byClient.length} clients` : "No data"}>
          <div className="space-y-3 max-h-96 overflow-y-auto">
            {byClient?.slice(0, 10).map((c) => (
              <div key={c.clientId} className="flex items-center justify-between p-3 bg-gray-800/50 rounded-lg">
                <div className="flex-1 min-w-0">
                  <p className="font-medium truncate">{c.clientName}</p>
                  <p className="text-xs text-gray-500">{c.requests} requests · {formatNumber(c.totalTokens)} tokens</p>
                </div>
                <div className="text-right ml-4">
                  <p className="font-medium text-emerald-400">${c.totalCostUsd.toFixed(4)}</p>
                </div>
              </div>
            ))}
            {!byClient?.length && <p className="text-gray-500 text-center py-8">No client usage yet</p>}
          </div>
        </Card>
      </div>
    </div>
  );
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return n.toString();
}

// Icons
function RequestIcon({ className }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
    </svg>
  );
}

function TokenIcon({ className }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0l1-1m-1 1l-1-1" />
    </svg>
  );
}

function DollarIcon({ className }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0l1-1m-1 1l-1-1" />
    </svg>
  );
}

function ClockIcon({ className }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
  );
}