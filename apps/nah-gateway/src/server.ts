import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from "node:http";
import { hostname } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";

import { GatewayStore } from "./store.js";
import type { Client, UsageRecord, GatewayEvent, StreamHub, Trace, Span, IngestPayload } from "./wire.js";

/** How long without a heartbeat before a client is drawn as idle. */
const CLIENT_LIVENESS_MS = 60_000;

export type GatewayServerOptions = {
  store: GatewayStore;
  assetDir?: string;
  port?: number;
  host?: string;
  server?: Server;
  token?: string;
  cwd?: string;
  stream?: StreamHub;
};

declare const __NAH_GATEWAY_VERSION__: string;

type Handler = (request: {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  store: GatewayStore;
  options: GatewayServerOptions;
  response: ServerResponse;
}) => Promise<unknown | undefined>;

const routes: Record<string, Handler> = {
  "GET /api/health": async () => ({ ok: true, service: "nah-gateway" }),

  "GET /api/info": async ({ options }) => ({
    service: "nah-gateway",
    version:
      typeof __NAH_GATEWAY_VERSION__ === "string"
        ? __NAH_GATEWAY_VERSION__
        : "0.0.0",
    cwd: options.cwd ?? "",
    token: Boolean(options.token),
  }),

  "GET /api/overview": async ({ store, query }) => ({
    ...store.overview(clientScope(query)),
    ...(query.get("buckets")
      ? {
          timeseries: store.timeseries(
            Number(query.get("buckets")),
            clientScope(query),
          ),
        }
      : {}),
  }),

  "GET /api/clients": async ({ store, query }) =>
    store.listClients({
      runningBefore: Date.now() - CLIENT_LIVENESS_MS,
      ...(query.get("cwd") ? { cwd: query.get("cwd")! } : {}),
    }),

  "GET /api/clients/:id": async ({ store, path }) =>
    store.getClient(path.split("/").pop()!) ?? null,

  "POST /api/clients": async ({ store, body }) => {
    const payload = body as {
      cwd?: string;
      id?: string;
      name?: string;
      model?: string;
      provider?: string;
      metadata?: Record<string, unknown>;
    };
    if (!payload?.cwd) return { error: "expected { cwd, name?, model?, provider? }" };
    const client = store.registerClient({
      ...(payload.id === undefined ? {} : { id: payload.id }),
      ...(payload.name === undefined ? {} : { name: payload.name }),
      cwd: payload.cwd,
      model: payload.model ?? null,
      provider: payload.provider ?? null,
      metadata: payload.metadata ?? {},
    });
    return { ok: true, client };
  },

  "DELETE /api/clients/:id": async ({ store, path }) => ({
    ok: store.deleteClient(path.split("/").pop()!),
  }),

  "GET /api/clients/:id/logs": async ({ store, path, query }) =>
    store.listClientLogs(
      path.split("/").at(-2)!,
      Number(query.get("limit") ?? 500),
    ),

  "GET /api/usage": async ({ store, query }) =>
    store.listUsage({
      limit: Number(query.get("limit") ?? 100),
      ...(query.get("clientId") ? { clientId: query.get("clientId")! } : {}),
      ...(query.get("model") ? { model: query.get("model")! } : {}),
      ...(query.get("provider") ? { provider: query.get("provider")! } : {}),
      ...(query.get("since") ? { since: Number(query.get("since")) } : {}),
      ...(query.get("until") ? { until: Number(query.get("until")) } : {}),
    }),

  "GET /api/usage/summary": async ({ store, query }) =>
    store.usageSummary(clientScope(query)),

  "GET /api/usage/by-model": async ({ store, query }) =>
    store.usageByModel(clientScope(query)),

  "GET /api/usage/by-provider": async ({ store, query }) =>
    store.usageByProvider(clientScope(query)),

  "GET /api/usage/by-client": async ({ store, query }) =>
    store.usageByClient(clientScope(query)),

  "POST /api/traces": async ({ store, body }) => {
    const payload = body as IngestPayload;
    if (!payload?.trace || !Array.isArray(payload.spans))
      return { error: "expected { trace, spans }" };
    const clientId = payload.agent
      ? store.registerClient(payload.agent).id
      : null;

    // Extract usage from trace/spans and record it
    const rootSpan = payload.spans.find((s: Span) => s.id === payload.trace.rootSpanId);
    if (rootSpan) {
      const inputTokens = Number(rootSpan.attributes?.["gen_ai.usage.input_tokens"] ?? 0);
      const outputTokens = Number(rootSpan.attributes?.["gen_ai.usage.output_tokens"] ?? 0);
      const totalTokens = Number(rootSpan.attributes?.["gen_ai.usage.total_tokens"] ?? inputTokens + outputTokens);
      const costUsd = Number(rootSpan.attributes?.["nah.cost.usd"] ?? 0);
      const latencyMs = payload.trace.endTime ? payload.trace.endTime - payload.trace.startTime : 0;

      if (totalTokens > 0 || latencyMs > 0) {
        store.recordUsage({
          clientId: clientId ?? "unknown",
          model: String(rootSpan.attributes?.["gen_ai.request.model"] ?? payload.trace.name ?? "unknown"),
          provider: String(rootSpan.attributes?.["gen_ai.provider"] ?? "unknown"),
          inputTokens,
          outputTokens,
          totalTokens,
          costUsd,
          latencyMs,
          timestamp: payload.trace.startTime,
          requestId: `req_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          metadata: {
            traceId: payload.trace.id,
            status: payload.trace.status,
          },
        });
      }
    }

    if (clientId) store.setClientState(clientId, { status: "connected" });
    return { ok: true, id: payload.trace.id, ...(clientId ? { clientId } : {}) };
  },

  "GET /api/stream": async ({ options, response }) => {
    options.stream?.add(response);
    return undefined;
  },
};

const clientScope = (query: URLSearchParams): { clientId?: string; cwd?: string } => {
  const clientId = query.get("clientId");
  const cwd = query.get("cwd");
  return {
    ...(clientId ? { clientId } : {}),
    ...(cwd ? { cwd } : {}),
  };
};

const matchRoute = (method: string, pathname: string): Handler | undefined => {
  const exact = routes[`${method} ${pathname}`];
  if (exact) return exact;
  const segments = pathname.split("/").filter(Boolean);
  for (const [key, handler] of Object.entries(routes)) {
    const [routeMethod, routePath = ""] = key.split(" ");
    if (routeMethod !== method) continue;
    const routeSegments = routePath.split("/").filter(Boolean);
    if (routeSegments.length !== segments.length) continue;
    if (
      routeSegments.every(
        (segment, index) =>
          segment.startsWith(":") || segment === segments[index],
      )
    ) {
      return handler;
    }
  }
  return undefined;
};

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

const serveAsset = (
  options: GatewayServerOptions,
  pathname: string,
  response: ServerResponse,
): void => {
  const directory = options.assetDir;
  const relative =
    pathname === "/" || pathname === ""
      ? "index.html"
      : pathname.replace(/^\/+/, "");
  if (!directory) {
    response.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    response.end(
      "The Gateway UI was not built. Run `pnpm --filter nah-gateway build`.\n",
    );
    return;
  }

  const root = resolve(directory);
  const target = resolve(root, normalize(relative));
  if (target !== root && !target.startsWith(root + sep)) {
    response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    response.end("forbidden\n");
    return;
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found\n");
    return;
  }

  const body = readFileSync(target);
  const hashed = target.includes(`${sep}assets${sep}`);
  response.writeHead(200, {
    "content-type":
      CONTENT_TYPES[extname(target)] ?? "application/octet-stream",
    "content-length": body.byteLength,
    "cache-control": hashed
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  });
  response.end(body);
};

const send = (
  response: ServerResponse,
  status: number,
  payload: unknown,
): void => {
  const body = JSON.stringify(payload ?? null);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
};

export const createGatewayServer = (options: GatewayServerOptions): Server => {
  const handler = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const url = new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? "localhost"}`,
    );
    const method = request.method ?? "GET";

    if (method === "OPTIONS") {
      response.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type, authorization",
      });
      response.end();
      return;
    }

    if (options.token) {
      const supplied =
        request.headers.authorization?.replace(/^Bearer\s+/i, "") ??
        url.searchParams.get("token") ??
        "";
      const ok =
        supplied.length === options.token.length &&
        createHash("sha256").update(supplied).digest("hex") ===
          createHash("sha256").update(options.token).digest("hex");
      if (!ok) {
        send(response, 401, { error: "unauthorized" });
        return;
      }
    }

    if (
      url.pathname === "/" ||
      url.pathname === "/index.html" ||
      !url.pathname.startsWith("/api/")
    ) {
      serveAsset(options, url.pathname, response);
      return;
    }

    if (!url.pathname.startsWith("/api/")) {
      send(response, 404, { error: "not found" });
      return;
    }

    const matched = matchRoute(method, url.pathname);
    if (!matched) {
      send(response, 404, { error: `no route for ${method} ${url.pathname}` });
      return;
    }

    try {
      const result = await matched({
        method,
        path: url.pathname,
        query: url.searchParams,
        body:
          method === "POST" || method === "PUT"
            ? await readBody(request)
            : undefined,
        store: options.store,
        options,
        response,
      });
      if (result === undefined && response.headersSent) return;
      send(response, result === undefined ? 204 : 200, result);
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      send(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return options.server ?? createServer(handler);
};

export type GatewayHandle = {
  server: Server;
  url: string;
  close(): Promise<void>;
};

export const startGatewayServer = async (
  options: GatewayServerOptions,
): Promise<GatewayHandle> => {
  const stream = createStreamHub(options.store);
  const server = createGatewayServer({ ...options, stream });
  const port = options.port ?? 4113;
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const bound =
    typeof address === "object" && address !== null ? address.port : port;
  return {
    server,
    url: `http://${host}:${bound}`,
    close: () =>
      new Promise<void>((resolve) => {
        stream.close();
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
};

const readBody = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim() === "") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

type StreamClient = ServerResponse & { _closed?: boolean };
const createStreamHub = (store: GatewayStore) => {
  const clients = new Set<StreamClient>();

  const broadcast = (event: GatewayEvent) => {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of clients) {
      if (!client._closed && client.writable) {
        client.write(data);
      }
    }
  };

  store.on((event) => broadcast(event));

  return {
    add(response: ServerResponse) {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.write("data: {\"type\":\"connected\"}\n\n");
      const client = response as StreamClient;
      client._closed = false;
      clients.add(client);
      response.on("close", () => {
        client._closed = true;
        clients.delete(client);
      });
    },
    close() {
      for (const client of clients) {
        if (!client._closed) {
          client.end();
        }
      }
      clients.clear();
    },
  };
};