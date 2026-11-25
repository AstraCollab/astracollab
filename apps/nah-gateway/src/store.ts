import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, basename } from "node:path";
import type { Client, UsageRecord, GatewayEvent, ClientLogLine } from "./wire.js";

// Re-export types for consumers
export type { Client, UsageRecord, GatewayEvent, ClientLogLine } from "./wire.js";

const parseJson = <T>(value: unknown, fallback: T): T => {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

const ageOutClient = (
  client: { status: Client["status"]; lastSeenAt: number },
  runningBefore: number | undefined,
): Client["status"] => {
  if (runningBefore === undefined) return client.status;
  if (client.status !== "connected") return client.status;
  return client.lastSeenAt >= runningBefore ? client.status : "idle";
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS clients (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  cwd         TEXT NOT NULL,
  model       TEXT,
  provider    TEXT,
  status      TEXT NOT NULL DEFAULT 'connected',
  started_at  INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  metadata    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS clients_seen_idx ON clients (last_seen_at DESC);

CREATE TABLE IF NOT EXISTS client_logs (
  client_id  TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  at         INTEGER NOT NULL,
  stream     TEXT NOT NULL,
  text       TEXT NOT NULL,
  PRIMARY KEY (client_id, seq)
);

CREATE TABLE IF NOT EXISTS usage (
  id             TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  model          TEXT NOT NULL,
  provider       TEXT NOT NULL,
  input_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  total_tokens   INTEGER NOT NULL DEFAULT 0,
  cost_usd       REAL NOT NULL DEFAULT 0,
  latency_ms     INTEGER NOT NULL DEFAULT 0,
  timestamp      INTEGER NOT NULL,
  request_id     TEXT NOT NULL,
  metadata       TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS usage_timestamp_idx ON usage (timestamp DESC);
CREATE INDEX IF NOT EXISTS usage_client_idx ON usage (client_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS usage_model_idx ON usage (model, timestamp DESC);
CREATE INDEX IF NOT EXISTS usage_provider_idx ON usage (provider, timestamp DESC);
`;

export class GatewayStore {
  private readonly db: DatabaseSync;
  private readonly listeners = new Set<(event: GatewayEvent) => void>();
  private readonly logInsert: ReturnType<DatabaseSync["prepare"]>;
  private readonly logSeq = new Map<string, number>();

  constructor(options: { path: string }) {
    if (options.path !== ":memory:") {
      mkdirSync(dirname(options.path), { recursive: true });
    }
    this.db = new DatabaseSync(options.path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.migrate();
    this.logInsert = this.db.prepare(
      "INSERT OR REPLACE INTO client_logs (client_id, seq, at, stream, text) VALUES (?, ?, ?, ?, ?)",
    );
  }

  private migrate(): void {
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS usage_client_idx ON usage (client_id, timestamp DESC)",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS usage_model_idx ON usage (model, timestamp DESC)",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS usage_provider_idx ON usage (provider, timestamp DESC)",
    );
  }

  on(listener: (event: GatewayEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: GatewayEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignored
      }
    }
  }

  registerClient(registration: {
    id?: string;
    name?: string;
    cwd: string;
    model?: string | null;
    provider?: string | null;
    metadata?: Record<string, unknown>;
  }): Client {
    const id = registration.id ?? `c_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const existing = this.getClient(id);
    const at = Date.now();
    const client: Client = {
      id,
      name:
        registration.name?.trim() ||
        existing?.name ||
        basename(registration.cwd) ||
        "unknown",
      cwd: registration.cwd,
      model: registration.model ?? existing?.model ?? null,
      provider: registration.provider ?? existing?.provider ?? null,
      status: "connected",
      startedAt: existing?.startedAt ?? at,
      lastSeenAt: at,
      metadata: {
        ...(existing?.metadata ?? {}),
        ...(registration.metadata ?? {}),
      },
    };
    this.db
      .prepare(
        `INSERT OR REPLACE INTO clients
         (id, name, cwd, model, provider, status, started_at, last_seen_at, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        client.id,
        client.name,
        client.cwd,
        client.model,
        client.provider,
        client.status,
        client.startedAt,
        client.lastSeenAt,
        JSON.stringify(client.metadata),
      );
    this.emit({ type: "client", clientId: client.id });
    return client;
  }

  setClientState(
    id: string,
    patch: {
      status?: Client["status"];
      model?: string | null;
      provider?: string | null;
      metadata?: Record<string, unknown>;
    },
  ): Client | null {
    const existing = this.getClient(id);
    if (!existing) return null;
    const client: Client = {
      ...existing,
      status: patch.status ?? existing.status,
      model: patch.model ?? existing.model,
      provider: patch.provider ?? existing.provider,
      lastSeenAt: Date.now(),
      metadata:
        patch.metadata === undefined
          ? existing.metadata
          : { ...existing.metadata, ...patch.metadata },
    };
    this.db
      .prepare(
        "UPDATE clients SET status = ?, model = ?, provider = ?, last_seen_at = ?, metadata = ? WHERE id = ?",
      )
      .run(
        client.status,
        client.model,
        client.provider,
        client.lastSeenAt,
        JSON.stringify(client.metadata),
        client.id,
      );
    this.emit({ type: "client", clientId: client.id });
    return client;
  }

  getClient(id: string): Client | null {
    const row = this.db.prepare("SELECT * FROM clients WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      cwd: String(row.cwd),
      model: row.model === null ? null : String(row.model),
      provider: row.provider === null ? null : String(row.provider),
      status: String(row.status) as Client["status"],
      startedAt: Number(row.started_at),
      lastSeenAt: Number(row.last_seen_at),
      metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
    };
  }

  listClients(filter: { runningBefore?: number; cwd?: string } = {}): Client[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.cwd) {
      clauses.push("cwd = ?");
      params.push(filter.cwd);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM clients ${where} ORDER BY last_seen_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      cwd: String(row.cwd),
      model: row.model === null ? null : String(row.model),
      provider: row.provider === null ? null : String(row.provider),
      status: ageOutClient(
        { status: String(row.status) as Client["status"], lastSeenAt: Number(row.last_seen_at) },
        filter.runningBefore,
      ),
      startedAt: Number(row.started_at),
      lastSeenAt: Number(row.last_seen_at),
      metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
    }));
  }

  deleteClient(id: string): boolean {
    this.db.prepare("DELETE FROM client_logs WHERE client_id = ?").run(id);
    this.logSeq.delete(id);
    const result = this.db.prepare("DELETE FROM clients WHERE id = ?").run(id);
    return Number(result.changes ?? 0) > 0;
  }

  appendClientLog(
    clientId: string,
    line: { stream: "stdout" | "stderr" | "system"; text: string },
  ): ClientLogLine {
    const entry: ClientLogLine = {
      seq: this.takeLogSeq(clientId),
      at: Date.now(),
      stream: line.stream,
      text: line.text,
    };
    this.logInsert.run(clientId, entry.seq, entry.at, entry.stream, entry.text);
    this.emit({ type: "log", clientId, line: entry });
    return entry;
  }

  private takeLogSeq(clientId: string): number {
    let next = this.logSeq.get(clientId);
    if (next === undefined) {
      const row = this.db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM client_logs WHERE client_id = ?",
        )
        .get(clientId) as { next?: number } | undefined;
      next = Number(row?.next ?? 1);
    }
    this.logSeq.set(clientId, next + 1);
    return next;
  }

  listClientLogs(clientId: string, limit = 500): ClientLogLine[] {
    const rows = this.db
      .prepare(
        "SELECT seq, at, stream, text FROM client_logs WHERE client_id = ? ORDER BY seq DESC LIMIT ?",
      )
      .all(clientId, limit) as Array<{
      seq: number;
      at: number;
      stream: string;
      text: string;
    }>;
    return rows
      .map((row) => ({
        seq: Number(row.seq),
        at: Number(row.at),
        stream: row.stream as ClientLogLine["stream"],
        text: String(row.text),
      }))
      .reverse();
  }

  recordUsage(record: Omit<UsageRecord, "id">): UsageRecord {
    const id = `u_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const fullRecord: UsageRecord = { ...record, id };
    this.db
      .prepare(
        `INSERT INTO usage
         (id, client_id, model, provider, input_tokens, output_tokens, total_tokens, cost_usd, latency_ms, timestamp, request_id, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        record.clientId,
        record.model,
        record.provider,
        record.inputTokens,
        record.outputTokens,
        record.totalTokens,
        record.costUsd,
        record.latencyMs,
        record.timestamp,
        record.requestId,
        JSON.stringify(record.metadata),
      );
    this.emit({ type: "usage", record: fullRecord });
    return fullRecord;
  }

  listUsage(filter: {
    limit?: number;
    clientId?: string;
    model?: string;
    provider?: string;
    since?: number;
    until?: number;
  } = {}): UsageRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.clientId) {
      clauses.push("client_id = ?");
      params.push(filter.clientId);
    }
    if (filter.model) {
      clauses.push("model = ?");
      params.push(filter.model);
    }
    if (filter.provider) {
      clauses.push("provider = ?");
      params.push(filter.provider);
    }
    if (filter.since !== undefined) {
      clauses.push("timestamp >= ?");
      params.push(filter.since);
    }
    if (filter.until !== undefined) {
      clauses.push("timestamp <= ?");
      params.push(filter.until);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM usage ${where} ORDER BY timestamp DESC LIMIT ?`,
      )
      .all(...params, filter.limit ?? 100) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      clientId: String(row.client_id),
      model: String(row.model),
      provider: String(row.provider),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      totalTokens: Number(row.total_tokens),
      costUsd: Number(row.cost_usd),
      latencyMs: Number(row.latency_ms),
      timestamp: Number(row.timestamp),
      requestId: String(row.request_id),
      metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
    }));
  }

  usageSummary(filter: { clientId?: string; cwd?: string } = {}): {
    requests: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    totalCostUsd: number;
    avgLatencyMs: number;
  } {
    const clause = filter.clientId
      ? "client_id = ?"
      : filter.cwd
      ? "client_id IN (SELECT id FROM clients WHERE cwd = ?)"
      : "";
    const scoped = filter.clientId
      ? [filter.clientId]
      : filter.cwd
      ? [filter.cwd]
      : [];
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS n,
            SUM(total_tokens) AS total_tokens,
            SUM(input_tokens) AS input_tokens,
            SUM(output_tokens) AS output_tokens,
            SUM(cost_usd) AS cost,
            AVG(latency_ms) AS avg_latency
         FROM usage ${clause ? `WHERE ${clause}` : ""}`,
      )
      .get(...scoped) as {
      n: number;
      total_tokens: number;
      input_tokens: number;
      output_tokens: number;
      cost: number;
      avg_latency: number;
    };
    return {
      requests: totals.n ?? 0,
      totalTokens: totals.total_tokens ?? 0,
      inputTokens: totals.input_tokens ?? 0,
      outputTokens: totals.output_tokens ?? 0,
      totalCostUsd: Number((totals.cost ?? 0).toFixed(6)),
      avgLatencyMs: Math.round(totals.avg_latency ?? 0),
    };
  }

  overview(filter: { clientId?: string; cwd?: string } = {}): {
    traces: number;
    errors: number;
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    medianDurationMs: number;
  } {
    // For gateway, "traces" = requests, "errors" = failed requests
    const clause = filter.clientId
      ? "client_id = ?"
      : filter.cwd
      ? "client_id IN (SELECT id FROM clients WHERE cwd = ?)"
      : "";
    const scoped = filter.clientId
      ? [filter.clientId]
      : filter.cwd
      ? [filter.cwd]
      : [];
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS n,
            SUM(CASE WHEN metadata LIKE '%"finishReason":"error"%' THEN 1 ELSE 0 END) AS errors,
            SUM(COALESCE(cost_usd, 0)) AS cost,
            SUM(COALESCE(input_tokens, 0)) AS input_tokens,
            SUM(COALESCE(output_tokens, 0)) AS output_tokens
         FROM usage ${clause ? `WHERE ${clause}` : ""}`,
      )
      .get(...scoped) as {
      n: number;
      errors: number;
      cost: number;
      input_tokens: number;
      output_tokens: number;
    };
    const durations = (
      this.db
        .prepare(
          `SELECT latency_ms AS ms FROM usage
         WHERE latency_ms > 0 ${clause ? `AND ${clause}` : ""}
         ORDER BY timestamp DESC LIMIT 500`,
        )
        .all(...scoped) as Array<{ ms: number }>
    ).map((row) => row.ms);
    const middle = Math.floor(durations.length / 2);
    const sorted = durations.sort((a, b) => a - b);
    return {
      traces: totals.n ?? 0,
      errors: totals.errors ?? 0,
      costUsd: Number((totals.cost ?? 0).toFixed(6)),
      inputTokens: totals.input_tokens ?? 0,
      outputTokens: totals.output_tokens ?? 0,
      medianDurationMs: sorted.length === 0 ? 0 : (sorted[middle] ?? 0),
    };
  }

  usageByModel(filter: { clientId?: string; cwd?: string } = {}): Array<{
    model: string;
    requests: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    totalCostUsd: number;
    avgLatencyMs: number;
  }> {
    const clause = filter.clientId
      ? "client_id = ?"
      : filter.cwd
      ? "client_id IN (SELECT id FROM clients WHERE cwd = ?)"
      : "";
    const scoped = filter.clientId
      ? [filter.clientId]
      : filter.cwd
      ? [filter.cwd]
      : [];
    const rows = this.db
      .prepare(
        `SELECT model,
            COUNT(*) AS n,
            SUM(total_tokens) AS total_tokens,
            SUM(input_tokens) AS input_tokens,
            SUM(output_tokens) AS output_tokens,
            SUM(cost_usd) AS cost,
            AVG(latency_ms) AS avg_latency
         FROM usage ${clause ? `WHERE ${clause}` : ""}
         GROUP BY model
         ORDER BY total_tokens DESC`,
      )
      .all(...scoped) as Array<{
      model: string;
      n: number;
      total_tokens: number | null;
      input_tokens: number | null;
      output_tokens: number | null;
      cost: number | null;
      avg_latency: number | null;
    }>;
    return rows.map((row) => ({
      model: row.model,
      requests: row.n,
      totalTokens: Number(row.total_tokens ?? 0),
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      totalCostUsd: Number((row.cost ?? 0).toFixed(6)),
      avgLatencyMs: Math.round(row.avg_latency ?? 0),
    }));
  }

  usageByProvider(filter: { clientId?: string; cwd?: string } = {}): Array<{
    provider: string;
    requests: number;
    totalTokens: number;
    totalCostUsd: number;
  }> {
    const clause = filter.clientId
      ? "client_id = ?"
      : filter.cwd
      ? "client_id IN (SELECT id FROM clients WHERE cwd = ?)"
      : "";
    const scoped = filter.clientId
      ? [filter.clientId]
      : filter.cwd
      ? [filter.cwd]
      : [];
    const rows = this.db
      .prepare(
        `SELECT provider,
            COUNT(*) AS n,
            SUM(total_tokens) AS total_tokens,
            SUM(cost_usd) AS cost
         FROM usage ${clause ? `WHERE ${clause}` : ""}
         GROUP BY provider
         ORDER BY total_tokens DESC`,
      )
      .all(...scoped) as Array<{
      provider: string;
      n: number;
      total_tokens: number | null;
      cost: number | null;
    }>;
    return rows.map((row) => ({
      provider: row.provider,
      requests: row.n,
      totalTokens: Number(row.total_tokens ?? 0),
      totalCostUsd: Number((row.cost ?? 0).toFixed(6)),
    }));
  }

  usageByClient(filter: { cwd?: string } = {}): Array<{
    clientId: string;
    clientName: string;
    requests: number;
    totalTokens: number;
    totalCostUsd: number;
    lastRequestAt: number;
  }> {
    const clause = filter.cwd ? "WHERE c.cwd = ?" : "";
    const scoped = filter.cwd ? [filter.cwd] : [];
    const rows = this.db
      .prepare(
        `SELECT c.id, c.name,
            COUNT(u.id) AS n,
            SUM(u.total_tokens) AS total_tokens,
            SUM(u.cost_usd) AS cost,
            MAX(u.timestamp) AS last_request
         FROM clients c
         LEFT JOIN usage u ON u.client_id = c.id
         ${clause}
         GROUP BY c.id
         ORDER BY total_tokens DESC NULLS LAST`,
      )
      .all(...scoped) as Array<{
      id: string;
      name: string;
      n: number | null;
      total_tokens: number | null;
      cost: number | null;
      last_request: number | null;
    }>;
    return rows.map((row) => ({
      clientId: row.id,
      clientName: row.name,
      requests: Number(row.n ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
      totalCostUsd: Number((row.cost ?? 0).toFixed(6)),
      lastRequestAt: row.last_request === null ? 0 : row.last_request,
    }));
  }

  timeseries(
    buckets = 24,
    filter: { clientId?: string; cwd?: string } = {},
  ): Array<{
    t: number;
    requests: number;
    totalTokens: number;
    totalCostUsd: number;
  }> {
    const clause = filter.clientId
      ? "client_id = ?"
      : filter.cwd
      ? "client_id IN (SELECT id FROM clients WHERE cwd = ?)"
      : "";
    const scoped = filter.clientId
      ? [filter.clientId]
      : filter.cwd
      ? [filter.cwd]
      : [];
    const rows = this.db
      .prepare(
        `SELECT timestamp, total_tokens, cost_usd FROM usage
         ${clause ? `WHERE ${clause}` : ""}
         ORDER BY timestamp ASC`,
      )
      .all(...scoped) as Array<{
      timestamp: number;
      total_tokens: number;
      cost_usd: number;
    }>;
    if (rows.length === 0) return [];
    const oldest = rows[0]!.timestamp;
    const newest = Date.now();
    const width = Math.max(1, Math.ceil((newest - oldest) / buckets));
    const series = Array.from({ length: buckets }, (_, index) => ({
      t: oldest + index * width,
      requests: 0,
      totalTokens: 0,
      totalCostUsd: 0,
    }));
    for (const row of rows) {
      const index = Math.min(
        buckets - 1,
        Math.max(0, Math.floor((row.timestamp - oldest) / width)),
      );
      const bucket = series[index]!;
      bucket.requests += 1;
      bucket.totalTokens += row.total_tokens;
      bucket.totalCostUsd += row.cost_usd;
    }
    return series.map((bucket) => ({
      t: bucket.t,
      requests: bucket.requests,
      totalTokens: bucket.totalTokens,
      totalCostUsd: Number(bucket.totalCostUsd.toFixed(6)),
    }));
  }

  pruneClients(olderThanMs: number): number {
    const cutoff = Date.now() - olderThanMs;
    const result = this.db
      .prepare(
        "DELETE FROM clients WHERE last_seen_at < ? AND status NOT IN ('connected')",
      )
      .run(cutoff);
    this.db
      .prepare(
        "DELETE FROM client_logs WHERE client_id NOT IN (SELECT id FROM clients)",
      )
      .run();
    this.logSeq.clear();
    return Number(result.changes ?? 0);
  }

  prune(olderThanMs: number): number {
    const cutoff = Date.now() - olderThanMs;
    const result = this.db
      .prepare("DELETE FROM usage WHERE timestamp < ?")
      .run(cutoff);
    return Number(result.changes ?? 0);
  }
}