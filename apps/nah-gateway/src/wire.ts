export type Client = {
  id: string;
  name: string;
  cwd: string;
  model: string | null;
  provider: string | null;
  status: ClientStatus;
  startedAt: number;
  lastSeenAt: number;
  metadata: Record<string, unknown>;
};

export type ClientStatus = "connected" | "idle" | "disconnected";

export type ClientLogLine = {
  seq: number;
  at: number;
  stream: "stdout" | "stderr" | "system";
  text: string;
};

export type UsageRecord = {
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
};

export type GatewayEvent =
  | { type: "usage"; record: UsageRecord }
  | { type: "client"; clientId: string }
  | { type: "log"; clientId: string; line: ClientLogLine };

export type StreamHub = {
  add(response: import("node:http").ServerResponse): void;
  close(): void;
};

export type Span = {
  id: string;
  traceId: string;
  parentId: string | null;
  name: string;
  kind: string;
  startTime: number;
  endTime: number | null;
  status: string;
  attributes: Record<string, unknown>;
};

export type Trace = {
  id: string;
  name: string;
  startTime: number;
  endTime: number | null;
  rootSpanId: string;
  status: string;
  tags: string[];
  metadata: Record<string, unknown>;
};

export type IngestPayload = {
  agent?: { id: string; name: string; cwd: string };
  trace: Trace;
  spans: Span[];
  final?: boolean;
};