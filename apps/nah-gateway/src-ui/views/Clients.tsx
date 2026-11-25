import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { Card, Table, Badge, formatTime } from "../components";

export default function Clients() {
  const { data: clients, isLoading } = useQuery({
    queryKey: ["clients", "list"],
    queryFn: () => api.listClients(),
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-white">Clients</h1>
        <p className="text-gray-500 mt-1">Connected applications and their usage</p>
      </header>

      <Card title="Connected Clients" subtitle={clients ? `${clients.length} clients` : "Loading..."}>
        {isLoading ? (
          <div className="flex justify-center py-8">Loading...</div>
        ) : (
          <Table
            columns={[
              { key: "name", header: "Name", render: (row) => (
                <div>
                  <p className="font-medium">{row.name}</p>
                  <p className="text-xs text-gray-500 truncate max-w-xs">{row.cwd}</p>
                </div>
              )},
              { key: "status", header: "Status", render: (row) => <Badge variant={statusColor(row.status)}>{row.status}</Badge> },
              { key: "model", header: "Model", render: (row) => row.model ?? <span className="text-gray-500">—</span> },
              { key: "provider", header: "Provider", render: (row) => row.provider ? <Badge variant={providerColor(row.provider)}>{row.provider}</Badge> : <span className="text-gray-500">—</span> },
              { key: "startedAt", header: "Started", render: (row) => formatTime(row.startedAt) },
              { key: "lastSeenAt", header: "Last Seen", render: (row) => formatTime(row.lastSeenAt) },
            ]}
            data={clients ?? []}
          />
        )}
      </Card>
    </div>
  );
}

function statusColor(status: string): "default" | "emerald" | "amber" | "red" {
  switch (status) {
    case "connected": return "emerald";
    case "idle": return "amber";
    case "disconnected": return "red";
    default: return "default";
  }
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