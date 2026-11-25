/**
 * Where a running Gateway announces itself.
 *
 * One small JSON file, written by the Gateway, read by every `nah` on the
 * machine. It is the whole discovery story: an agent that finds this file sends
 * its traces there, and an agent that does not find it sends nothing anywhere.
 * That is what makes "turn on telemetry by starting the Gateway" an honest default
 * rather than a switch nobody remembered to set.
 *
 * The file is written 0600 because it holds the token, and the token is what
 * stands between a colleague on the LAN and the contents of your prompts.
 */
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";

/** Gateway endpoint has the same shape as Studio endpoint. */
export type GatewayEndpoint = {
  /** Base URL, e.g. `http://127.0.0.1:4113`. */
  url: string;
  /** Required only when the Gateway is not bound to loopback. */
  token?: string;
  /** The Gateway's pid, so a stale file can be told from a live one. */
  pid: number;
  startedAt: number;
  version: string;
  /** The `nah` binary that started this Gateway, if it was started by one. */
  nahBin?: string;
  /** Directory the Gateway was pointed at. */
  cwd?: string;
};

export const GATEWAY_PACKAGE = "nah-gateway";

export const gatewayEndpointPath = (home: string = os.homedir()): string =>
  nodePath.join(home, ".nah", "gateway.json");

/**
 * Read the endpoint, or null when there is not one.
 *
 * Never throws: every caller treats a missing or corrupt file as "no Gateway",
 * because a gateway that cannot start should not be a gateway that cannot be
 * read from either.
 */
export const readGatewayEndpoint = async (
  path: string = gatewayEndpointPath(),
): Promise<GatewayEndpoint | null> => {
  try {
    const parsed = JSON.parse(
      await fs.readFile(path, "utf8"),
    ) as Partial<GatewayEndpoint>;
    if (typeof parsed.url !== "string" || typeof parsed.pid !== "number")
      return null;
    return {
      url: parsed.url,
      ...(parsed.token === undefined ? {} : { token: parsed.token }),
      pid: parsed.pid,
      startedAt: parsed.startedAt ?? 0,
      version: parsed.version ?? "unknown",
      ...(parsed.nahBin === undefined ? {} : { nahBin: parsed.nahBin }),
      ...(parsed.cwd === undefined ? {} : { cwd: parsed.cwd }),
    };
  } catch {
    return null;
  }
};

/** Write it atomically, so an agent never reads half a file. */
export const writeGatewayEndpoint = async (
  endpoint: GatewayEndpoint,
  path: string = gatewayEndpointPath(),
): Promise<void> => {
  await fs.mkdir(nodePath.dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(endpoint, null, 2)}\n`, {
    mode: 0o600,
  });
  await fs.rename(temporaryPath, path);
  await fs.chmod(path, 0o600).catch(() => undefined);
};

/**
 * Remove it, but only if it is still ours.
 *
 * Two Gateways on one machine is a mistake, not a scenario; whichever exits first
 * would otherwise delete the other's file and leave every agent talking to a
 * closed port.
 */
export const clearGatewayEndpoint = async (
  pid: number,
  path: string = gatewayEndpointPath(),
): Promise<void> => {
  const existing = await readGatewayEndpoint(path);
  if (existing && existing.pid !== pid) return;
  await fs.rm(path, { force: true });
};

/** Whether a process is still running. Signals 0: exists, and we may signal it. */
export const isGatewayProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The Gateway to talk to, or null.
 *
 * A file whose process is gone is not an endpoint. The alternative is every agent
 * on the machine retrying a dead port for as long as the file survives, and a
 * gateway the user stopped an hour ago still claiming to be there.
 */
export const liveGatewayEndpoint = async (
  path: string = gatewayEndpointPath(),
): Promise<GatewayEndpoint | null> => {
  const endpoint = await readGatewayEndpoint(path);
  if (!endpoint) return null;
  return isGatewayProcessAlive(endpoint.pid) ? endpoint : null;
};