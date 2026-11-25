#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { createGatewayServer, startGatewayServer, GatewayStore, createProxyServerFromEnv } from "./index.js";
import { writeGatewayEndpoint, clearGatewayEndpoint, gatewayEndpointPath } from "./endpoint.js";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    port: { type: "string", short: "p" },
    host: { type: "string", short: "h" },
    db: { type: "string", short: "d" },
    token: { type: "string", short: "t" },
    "proxy-port": { type: "string" },
    "proxy-host": { type: "string" },
    "no-proxy": { type: "boolean" },
    help: { type: "boolean" },
    version: { type: "boolean" },
  },
  allowPositionals: true,
});

if (values.help) {
  console.log(`
Usage: nah-gateway [options]

Options:
  -p, --port <port>           API server port (default: 4113)
  -h, --host <host>           API server host (default: 127.0.0.1)
  -d, --db <path>             Database path (default: ~/.nah/gateway.db)
  -t, --token <token>         Auth token for API access
      --proxy-port <port>     Proxy server port (default: 4114)
      --proxy-host <host>     Proxy server host (default: 127.0.0.1)
      --no-proxy              Disable proxy server
  --help                      Show this help
  --version                   Show version

Environment variables:
  NAH_GATEWAY_TOKEN           Auth token for API access
  NAH_GATEWAY_DB              Database path
  OPENAI_API_KEY              OpenAI API key for proxy
  ANTHROPIC_API_KEY           Anthropic API key for proxy
  GOOGLE_API_KEY              Google API key for proxy
  AZURE_OPENAI_API_KEY        Azure OpenAI API key
  AZURE_OPENAI_ENDPOINT       Azure OpenAI endpoint
`);
  process.exit(0);
}

if (values.version) {
  console.log("0.0.1-beta.1");
  process.exit(0);
}

const port = Number(values.port ?? process.env.NAH_GATEWAY_PORT ?? 4113);
const host = values.host ?? process.env.NAH_GATEWAY_HOST ?? "127.0.0.1";
const dbPath = values.db ?? process.env.NAH_GATEWAY_DB ?? resolve(homedir(), ".nah", "gateway.db");
const token = values.token ?? process.env.NAH_GATEWAY_TOKEN;
const proxyPort = Number(values["proxy-port"] ?? process.env.NAH_GATEWAY_PROXY_PORT ?? 4114);
const proxyHost = values["proxy-host"] ?? process.env.NAH_GATEWAY_PROXY_HOST ?? "127.0.0.1";
const enableProxy = !values["no-proxy"];

const store = new GatewayStore({ path: dbPath });

// Prune old data periodically
const PRUNE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
setInterval(() => {
  store.prune(90 * 24 * 60 * 60 * 1000); // 90 days
  store.pruneClients(30 * 24 * 60 * 60 * 1000); // 30 days
}, PRUNE_INTERVAL_MS);

async function main() {
  // Start API server
  const apiHandle = await startGatewayServer({
    store,
    port,
    host,
    token,
    assetDir: resolve(import.meta.dirname, "..", "dist", "ui"),
    cwd: process.cwd(),
  });

  console.log(`🚀 nah-gateway API running at ${apiHandle.url}`);

  // Start proxy server if enabled
  let proxyServer: ReturnType<typeof createProxyServerFromEnv> | null = null;
  if (enableProxy) {
    proxyServer = createProxyServerFromEnv(store);
    await new Promise<void>((resolve, reject) => {
      proxyServer!.once("error", reject);
      proxyServer!.listen(proxyPort, proxyHost, () => {
        proxyServer!.off("error", reject);
        console.log(`🔀 nah-gateway proxy running at http://${proxyHost}:${proxyPort}`);
        resolve();
      });
    });
  }

  // Write endpoint file for nah telemetry discovery
  const endpoint = {
    url: apiHandle.url,
    token,
    pid: process.pid,
    startedAt: Date.now(),
    version: "0.0.1-beta.1",
    cwd: process.cwd(),
  };
  await writeGatewayEndpoint(endpoint);

  console.log(`📡 nah-gateway endpoint written to ${gatewayEndpointPath()}`);

  // Handle shutdown
  const shutdown = async () => {
    console.log("\n👋 Shutting down...");
    await apiHandle.close();
    if (proxyServer) {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
    await clearGatewayEndpoint(process.pid);
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error("Failed to start gateway:", error);
  process.exit(1);
});