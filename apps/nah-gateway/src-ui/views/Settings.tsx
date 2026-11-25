import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { Card, CopyButton } from "../components";

export default function Settings() {
  const { data: info } = useQuery({ queryKey: ["info"], queryFn: api.info });
  const { data: overview } = useQuery({ queryKey: ["overview"], queryFn: () => api.overview() });

  return (
    <div className="space-y-6 max-w-3xl">
      <header>
        <h1 className="text-2xl font-bold text-white">Settings</h1>
        <p className="text-gray-500 mt-1">Gateway configuration and information</p>
      </header>

      <Card title="Gateway Info">
        <dl className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <dt className="text-gray-500">Service</dt>
            <dd className="font-mono text-white">{info?.service ?? "—"}</dd>
            <dt className="text-gray-500">Version</dt>
            <dd className="font-mono text-white">{info?.version ?? "—"}</dd>
            <dt className="text-gray-500">Workspace</dt>
            <dd className="font-mono text-white truncate">{info?.cwd ?? "—"}</dd>
            <dt className="text-gray-500">Auth Token</dt>
            <dd className="font-mono text-white">{info?.token ? "Enabled" : "Disabled"}</dd>
          </div>
        </dl>
      </Card>

      <Card title="Database Statistics" subtitle={overview ? `${overview.traces} requests tracked` : "Loading..."}>
        <dl className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <StatItem label="Total Requests" value={overview?.requests.toLocaleString() ?? "—"} />
          <StatItem label="Total Tokens" value={overview ? formatNumber(overview.totalTokens) : "—"} />
          <StatItem label="Input Tokens" value={overview ? formatNumber(overview.inputTokens) : "—"} />
          <StatItem label="Output Tokens" value={overview ? formatNumber(overview.outputTokens) : "—"} />
          <StatItem label="Total Cost" value={overview ? `$${overview.totalCostUsd.toFixed(4)}` : "—"} />
          <StatItem label="Avg Latency" value={overview ? `${overview.avgLatencyMs}ms` : "—"} />
        </dl>
      </Card>

      <Card title="Environment Variables" subtitle="Required for proxy functionality">
        <div className="space-y-3">
          {ENV_VARS.map((v) => (
            <EnvVarRow key={v.key} {...v} />
          ))}
        </div>
      </Card>

      <Card title="API Endpoints" subtitle="Use these endpoints to integrate with the gateway">
        <div className="space-y-3 font-mono text-sm">
          <EndpointRow method="GET" path="/api/health" description="Health check" />
          <EndpointRow method="GET" path="/api/info" description="Gateway information" />
          <EndpointRow method="GET" path="/api/overview" description="Usage overview with optional time series" />
          <EndpointRow method="GET" path="/api/usage" description="List usage records with filters" />
          <EndpointRow method="GET" path="/api/usage/summary" description="Aggregated usage statistics" />
          <EndpointRow method="GET" path="/api/usage/by-model" description="Usage grouped by model" />
          <EndpointRow method="GET" path="/api/usage/by-provider" description="Usage grouped by provider" />
          <EndpointRow method="GET" path="/api/usage/by-client" description="Usage grouped by client" />
          <EndpointRow method="GET" path="/api/clients" description="List connected clients" />
          <EndpointRow method="POST" path="/api/clients" description="Register a new client" />
          <EndpointRow method="GET" path="/api/stream" description="Server-sent events stream" />
        </div>
      </Card>

      <Card title="Proxy Configuration" subtitle="Configure the LLM proxy server">
        <div className="space-y-4">
          <ProxyConfigRow name="OpenAI" envVar="OPENAI_API_KEY" baseUrl="OPENAI_BASE_URL" defaultUrl="https://api.openai.com/v1" />
          <ProxyConfigRow name="Anthropic" envVar="ANTHROPIC_API_KEY" baseUrl="ANTHROPIC_BASE_URL" defaultUrl="https://api.anthropic.com/v1" />
          <ProxyConfigRow name="Google" envVar="GOOGLE_API_KEY" baseUrl="GOOGLE_BASE_URL" defaultUrl="https://generativelanguage.googleapis.com/v1beta" />
          <ProxyConfigRow name="Azure OpenAI" envVar="AZURE_OPENAI_API_KEY" baseUrl="AZURE_OPENAI_ENDPOINT" defaultUrl="(your endpoint)" />
        </div>
      </Card>
    </div>
  );
}

const ENV_VARS = [
  { key: "NAH_GATEWAY_TOKEN", description: "Auth token for API access (optional)", required: false },
  { key: "NAH_GATEWAY_DB", description: "Database path (default: ~/.nah/gateway.db)", required: false },
  { key: "OPENAI_API_KEY", description: "OpenAI API key for proxy", required: false },
  { key: "ANTHROPIC_API_KEY", description: "Anthropic API key for proxy", required: false },
  { key: "GOOGLE_API_KEY", description: "Google API key for proxy", required: false },
  { key: "AZURE_OPENAI_API_KEY", description: "Azure OpenAI API key", required: false },
  { key: "AZURE_OPENAI_ENDPOINT", description: "Azure OpenAI endpoint URL", required: false },
];

function EnvVarRow({ key, description, required }: { key: string; description: string; required: boolean }) {
  const value = process.env[key];
  const isSet = !!value;
  return (
    <div className="flex items-center justify-between p-3 bg-gray-800/50 rounded-lg">
      <div className="flex items-center gap-3">
        <code className="text-sm bg-gray-700 px-2 py-1 rounded">{key}</code>
        <span className={`text-xs px-2 py-0.5 rounded ${isSet ? "bg-emerald-900/30 text-emerald-300" : "bg-red-900/30 text-red-300"}`}>
          {isSet ? "Set" : "Not set"}
        </span>
      </div>
      <div className="flex items-center gap-2 text-sm text-gray-500">
        <span>{description}</span>
        {required && <span className="text-red-400">(required)</span>}
      </div>
    </div>
  );
}

function EndpointRow({ method, path, description }: { method: string; path: string; description: string }) {
  return (
    <div className="flex items-center gap-3 p-3 bg-gray-800/50 rounded-lg">
      <span className={`px-2 py-0.5 text-xs font-medium rounded ${method === "GET" ? "bg-blue-900/30 text-blue-300" : "bg-emerald-900/30 text-emerald-300"}`}>
        {method}
      </span>
      <code className="text-sm flex-1">{path}</code>
      <span className="text-gray-500 text-sm">{description}</span>
      <CopyButton text={path} />
    </div>
  );
}

function ProxyConfigRow({ name, envVar, baseUrl, defaultUrl }: { name: string; envVar: string; baseUrl: string; defaultUrl: string }) {
  const apiKey = process.env[envVar];
  const customUrl = process.env[baseUrl];
  return (
    <div className="p-3 bg-gray-800/50 rounded-lg">
      <div className="flex items-center justify-between mb-2">
        <span className="font-medium">{name}</span>
        <span className={`text-xs px-2 py-0.5 rounded ${apiKey ? "bg-emerald-900/30 text-emerald-300" : "bg-red-900/30 text-red-300"}`}>
          {apiKey ? "Configured" : "Not configured"}
        </span>
      </div>
      <div className="text-sm text-gray-500 space-y-1">
        <p><code>{envVar}</code>: {apiKey ? "••••••••" : "not set"}</p>
        <p><code>{baseUrl}</code>: {customUrl ?? defaultUrl}</p>
      </div>
    </div>
  );
}

function StatItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="p-3 bg-gray-800/50 rounded-lg">
      <dt className="text-xs text-gray-500 uppercase tracking-wider">{label}</dt>
      <dd className="text-lg font-bold text-white mt-1">{value}</dd>
    </div>
  );
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return n.toString();
}