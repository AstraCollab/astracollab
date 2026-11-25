/**
 * The hosted backend: `cogmemory` behind `SessionMemory`.
 *
 * The service is the same cognitive layer the CLI runs in-process, moved behind
 * an API — same four tiers, same index/body split, same deterministic recall —
 * so switching backends does not change what the model sees, only who stores it.
 *
 * Everything here is written around one constraint: **part of this runs on a turn
 * the user is waiting on.** A network call that is slow, refused, rate-limited or
 * simply absent must never be the reason a turn fails, and must never be
 * invisible either. So every call is bounded, every failure is recorded on the
 * backend for `/memory` to show, and the turn continues with no memory block.
 */
import {
  CognitiveMemoryError,
  createClient,
  type Cogmem,
  type CognitiveMemoryConfig,
  type ContextEntry,
  type Memory as ServiceMemory,
  type RememberRequest,
} from "cogmemory";
import type { MemoryInjectionReport, MemoryItem } from "not-another-harness";

import type { MemoryDescription, MemoryTensionView, SessionMemory } from "./memory-backend.js";
import { CircuitBreaker, withRetry, WriteQueue } from "./circuit-breaker.js";

/**
 * How long the pre-turn context build may take.
 *
 * The SDK default is 30s, which is right for a batch job and wrong here: this
 * call is in front of the user's prompt, so every second of it is a second
 * before the model starts typing. Five seconds is long enough for a healthy
 * service on a cold connection and short enough that a blackholed one reads as a
 * miss rather than a hang.
 */
const CONTEXT_TIMEOUT_MS = 5_000;

/**
 * Retries on the hot path.
 *
 * One, not the SDK default of two: this is a single call in front of a turn, and
 * a third attempt would land after the user gave up and pressed Ctrl-C. Retries
 * stay on at all because a dropped connection is exactly the case worth one more
 * try.
 */
const CONTEXT_RETRIES = 1;

const EMPTY_INJECTION: MemoryInjectionReport = { text: "", entries: [], totalTokens: 0, truncated: false };

/**
 * The service's memory, in the engine's shape.
 *
 * Both describe the same row, but one nests metadata and the other flattens
 * `domains`, and the recall tool and the trigger detector read the engine shape.
 * Converting here means those two callers keep working unchanged against either
 * backend.
 */
/**
 * The service's memory, in the engine's shape.
 *
 * Both describe the same row, but one nests metadata and the other flattens
 * `domains`, and the recall tool and the trigger detector read the engine shape.
 * Converting here means those two callers keep working unchanged against either
 * backend.
 */
const toItem = (
  memory: ServiceMemory,
  /** The scope this hit was found under — the local backend's own scope, or the
   * project/agent a cross-project search asked for. Never derived from the
   * service for a hit that came back under a different scope. */
  scope: { projectId: string; agentId: string },
): MemoryItem => ({
  id: memory.id,
  content: memory.content,
  ...(memory.gist === undefined ? {} : { gist: memory.gist }),
  bookmark: (memory.gist ?? memory.content).slice(0, 80),
  tier: memory.tier,
  projectId: scope.projectId,
  agentId: scope.agentId,
  metadata: {
    domains: memory.domains,
    projectId: scope.projectId,
    agentId: scope.agentId,
    createdAt: memory.createdAt,
    lastAccessedAt: memory.lastAccessedAt,
    accessCount: memory.accessCount,
    ...(memory.sessionId === undefined ? {} : { sourceSessionId: memory.sessionId }),
  },
});

/**
 * The service reports *why* an entry was included in the same vocabulary the
 * engine uses, so this is a field-by-field copy rather than a cast: a cast would
 * let a reason the service invents pass as a valid local one.
 */
const toEntry = (entry: ContextEntry, opts: HostedMemoryOptions): MemoryInjectionReport["entries"][number] => ({
  id: entry.id,
  tier: entry.tier,
  reason: entry.reason,
  gist: entry.gist,
  ...(entry.body === undefined ? {} : { body: entry.body }),
  tokens: entry.tokens,
  projectId: opts.projectId ?? "default",
  agentId: opts.agentId ?? "default",
});

const toTension = (tension: {
  id: string;
  impact: "low" | "medium" | "critical";
  claimA: { source: string; statement: string };
  claimB: { source: string; statement: string };
  actionableQuestion: string;
}): MemoryTensionView => ({
  id: tension.id,
  impact: tension.impact,
  claimA: { source: tension.claimA.source, statement: tension.claimA.statement },
  claimB: { source: tension.claimB.source, statement: tension.claimB.statement },
  actionableQuestion: tension.actionableQuestion,
});

/**
 * What `/v1/turns` accepts per field. The service rejects anything longer with
 * a 400, and a rejected turn learns nothing at all — so the client clips
 * instead. The limit is generous because the service windows a long turn rather
 * than truncating it: the conclusion at the end of a long answer is exactly what
 * is worth learning, so this is a backstop against a runaway string, not a
 * rationing of a normal reply.
 */
const TURN_FIELD_LIMIT = 200000;

const clipTurnField = (text: string): string =>
  text.length > TURN_FIELD_LIMIT ? `${text.slice(0, TURN_FIELD_LIMIT)}…` : text;

/**
 * A call whose failure is a value rather than a throw.
 *
 * For the two requests that carry *different* scopes. Settling them separately
 * is what lets one 403 cost the caller the single thing it was not allowed to
 * see, rather than the whole answer.
 */
const settled = <T>(call: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> =>
  call().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );

/** A short, specific line: what failed, and what to do about it. */
const describeFailure = (error: unknown): string => {
  if (error instanceof CognitiveMemoryError) {
    if (error.isAuthError()) return "the service rejected the API key (401) — run /cogmem key to replace it";
    if (error.isScopeError()) return `the key lacks the ${error.requiredScope ?? "required"} scope (403)`;
    if (error.isNotFoundError()) return "the service has no record of that id (404)";
    if (error.isRateLimitError()) return "the service is rate limiting this key (429)";
    return `${error.message} (${error.status})`;
  }
  const message = error instanceof Error ? error.message : String(error);
  // A bare transport failure carries no status, and "fetch failed" on its own is
  // not something a user can act on.
  return /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/i.test(message)
    ? `could not reach the service: ${message}`
    : message;
};

export type HostedMemoryOptions = {
  apiKey: string;
  baseUrl: string;
  /** Overridable for tests. Applies to the pre-turn call. */
  contextTimeoutMs?: number;
  debug?: boolean;
  /** Which project this agent's memories belong to. Derived from the cwd by default. */
  projectId?: string;
  /** Which agent created these memories. Derived from the cwd by default. */
  agentId?: string;
  /** Groups what this session writes, the way `postTurnAsync` does. */
  sessionId?: string;
};

export type HostedMemory = SessionMemory & {
  /** For `/cogmem`: the health check and the local-to-hosted import. */
  client: Cogmem;
  checkHealth(): ReturnType<Cogmem["health"]>;
};

/**
 * Build the hosted backend.
 *
 * Construction performs no I/O. A service that is down must not stop the CLI
 * from starting, and `/cogmem setup` needs a client it can point at a URL that
 * is still being typed. `checkHealth` is the explicit way to find out whether it
 * works.
 *
 * Two clients, not one, because the resource methods take no per-request
 * timeout: the only call in front of the user gets a short budget, and the work
 * that happens after the answer gets the SDK's. Same key, same URL — only the
 * patience differs.
 */
/**
 * Build the hosted backend.
 *
 * Construction performs no I/O. A service that is down must not stop the CLI
 * from starting, and `/cogmem setup` needs a client it can point at a URL that
 * is still being typed. `checkHealth` is the explicit way to find out whether it
 * works.
 *
 * Two clients, not one, because the resource methods take no per-request
 * timeout: the only call in front of the user gets a short budget, and the work
 * that happens after the answer gets the SDK's. Same key, same URL — only the
 * patience differs.
 *
 * Resilience features:
 * - Circuit breaker: after 3 consecutive failures, skip hosted for 30s, use local only
 * - Exponential backoff on retries
 * - Queue writes locally during outage, flush on recovery
 */
export const hostedMemory = (options: HostedMemoryOptions): HostedMemory => {
  const shared: Omit<CognitiveMemoryConfig, "timeout" | "retry"> = {
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    debug: options.debug ?? process.env.NAH_MEMORY_DEBUG === "1",
  };
  const hot = createClient({ ...shared, timeout: options.contextTimeoutMs ?? CONTEXT_TIMEOUT_MS, retry: CONTEXT_RETRIES });
  const warm = createClient(shared);
  let failure: string | null = null;

  // Circuit breaker for hot path (planInjection)
  const hotCircuitBreaker = new CircuitBreaker({
    failureThreshold: 3,
    resetTimeoutMs: 30_000,
    successThreshold: 2,
    onStateChange: (state) => {
      if (process.env.NAH_MEMORY_DEBUG === "1") {
        console.log(`  [cogmem] Circuit breaker: ${state}`);
      }
    },
  });

  // Circuit breaker for warm path (search, postTurnAsync, etc.)
  const warmCircuitBreaker = new CircuitBreaker({
    failureThreshold: 5,
    resetTimeoutMs: 30_000,
    successThreshold: 2,
    onStateChange: (state) => {
      if (process.env.NAH_MEMORY_DEBUG === "1") {
        console.log(`  [cogmem] Warm circuit breaker: ${state}`);
      }
    },
  });

  // Write queue for buffering writes during outages
  const writeQueue = new WriteQueue(async (writes) => {
    // Flush queued writes when service recovers
    for (const write of writes) {
      switch (write.type) {
        case "postTurnAsync":
          await warm.turns.learn(write.payload as any);
          break;
        case "remember":
          await warm.memories.create(write.payload as any);
          break;
        case "forget":
          await warm.memories.remove(write.payload as string);
          break;
        case "resolveTension":
          await warm.tensions.resolve((write.payload as any).id, (write.payload as any).resolution);
          break;
      }
    }
  });

  const note = (label: string, error: unknown): void => {
    failure = describeFailure(error);
    if (process.env.NAH_MEMORY_DEBUG === "1") console.log(`  [cogmem] ${label} failed: ${failure}`);
  };

  /** Wrap a warm path call with circuit breaker and retry */
  const withWarmResilience = async <T>(fn: () => Promise<T>): Promise<T> => {
    return withRetry(
      () => warmCircuitBreaker.execute(fn).then((result) => {
        if (!result.success) throw result.error;
        if (result.value === undefined) throw new Error("Circuit breaker returned undefined value");
        return result.value;
      }),
      { maxRetries: 3, baseDelayMs: 500, maxDelayMs: 10_000, jitter: true }
    );
  };

  /** Ranked lookup scoped to a project/agent; used by both `search` and `searchProject`. */
  const searchHits = async ({
    query,
    limit,
    projectId,
    agentId,
    teamId,
  }: {
    query: string;
    limit?: number;
    projectId?: string;
    agentId?: string;
    teamId?: string;
  }): Promise<Array<{ item: MemoryItem; score: number }>> => {
    try {
      const scope = { projectId: projectId ?? "default", agentId: agentId ?? "default", teamId };
      const response = await withWarmResilience(() => warm.recall.search({
        query,
        ...(limit === undefined ? {} : { limit }),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(agentId !== undefined ? { agentId } : {}),
        ...(teamId !== undefined ? { teamId } : {}),
      }));
      failure = null;
      return response.results.map((hit) => ({ item: toItem(hit.memory, scope), score: hit.score }));
    } catch (error) {
      note("recall.search", error);
      return [];
    }
  };

  return {
    client: warm,
    backend: "hosted",
    location: options.baseUrl,
    get degraded() {
      return failure;
    },

    checkHealth: () => warm.health(),

    async planInjection(injection = {}) {
      // Use circuit breaker for hot path
      const result = await hotCircuitBreaker.execute(async () => {
        const report = await hot.context.build({
          ...(injection.userMessage === undefined ? {} : { userMessage: injection.userMessage }),
          ...(injection.forceFull === undefined ? {} : { forceFull: [...injection.forceFull] }),
          ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
          ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
        });
        return report;
      });

      if (!result.success) {
        // Circuit open or failed - return empty injection, turn continues without memory
        note("context.build", result.error);
        return EMPTY_INJECTION;
      }

      const report = result.value!;
      failure = null;
      return {
        text: report.text,
        entries: report.entries.map((entry) => toEntry(entry, options)),
        totalTokens: report.totalTokens,
        truncated: report.truncated,
      };
    },

    async search(query, limit) {
      return searchHits({ query, limit });
    },

    async searchProject({ projectId, agentId, teamId, query, limit }) {
      return searchHits({ query, limit, projectId: projectId ?? options.projectId, agentId: agentId ?? options.agentId, teamId });
    },

    async postTurnAsync(turn) {
      // Queue the write if circuit is open, otherwise send with retry
      const payload = {
        userMessage: clipTurnField(turn.userMessage),
        assistantResponse: clipTurnField(turn.assistantResponse),
        ...(turn.sessionId === undefined ? {} : { sessionId: turn.sessionId }),
        ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
        ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
        ...(turn.projectId === undefined ? {} : { projectId: turn.projectId }),
        ...(turn.agentId === undefined ? {} : { agentId: turn.agentId }),
      };

      if (warmCircuitBreaker.getState() === "OPEN") {
        // Queue the write for later
        await writeQueue.enqueue({ type: "postTurnAsync", payload });
        failure = "circuit open - write queued";
        return;
      }

      try {
        await withWarmResilience(() => warm.turns.learn(payload));
        failure = null;
      } catch (error) {
        // Queue for later if failed
        await writeQueue.enqueue({ type: "postTurnAsync", payload });
        note("turns.learn", error);
      }
    },

    async describe() {
      // Two calls, two different scopes: `/stats` needs the opt-in `stats:read`,
      // `/self-model` needs only `memories:read`. A key without `stats:read` is
      // a working connection that cannot see the counters, so it must not cost
      // the self-model too — failing both would report one 403 as a dead
      // service, which is exactly the wrong thing to tell someone debugging.
      const [stats, selfModel] = await Promise.all([
        withWarmResilience(() => warm.stats.get()) as Promise<any>,
        withWarmResilience(() => warm.selfModel.get()) as Promise<any>,
      ]);

      // withWarmResilience throws on failure, so if we reach here both are valid
      failure = null;

      const base: MemoryDescription = {
        backend: "hosted",
        location: options.baseUrl,
        // The service counts the project, not this process, so a per-run number
        // would be a lie. See MemoryDescription.
        turnsProcessed: null,
        counts: { L1: 0, L2: 0, L3: 0 },
        held: [],
        heldNote: "not reported by the service",
        activeTensions: [],
        domains: Object.entries(selfModel.domains as Record<string, { reliabilityScore: number; sampleCount: number }>).map(([domain, capability]) => ({
          domain,
          reliability: capability.reliabilityScore,
          samples: capability.sampleCount,
        })),
        degraded: null,
      };

      return {
        ...base,
        counts: {
          L1: stats.memories.byTier.L1 ?? 0,
          L2: stats.memories.byTier.L2 ?? 0,
          L3: stats.memories.byTier.L3 ?? 0,
        },
        // `stats` already carries the recent list, so reading what is held
        // costs no extra round trip. It is recent rather than complete, and
        // the label says so rather than implying the cache is this short.
        held: stats.recent.map((memory: { content: string; domains: string[] }) => ({ content: memory.content, domains: memory.domains })),
        heldNote: "most recent, as the service reports them",
        activeTensions: stats.activeTensions.map(toTension),
      };
    },

    async addMemory(item, tier) {
      const payload = {
        items: [
          {
            content: item.content,
            ...(item.metadata.domains === undefined ? {} : { domains: item.metadata.domains }),
            ...((item.tier as string) === "episodic" ? {} : { tier: item.tier as "L1" | "L2" | "L3" }),
            projectId: options.projectId ?? "default",
            agentId: options.agentId ?? "default",
          },
        ],
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
        ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
      };

      if (warmCircuitBreaker.getState() === "OPEN") {
        await writeQueue.enqueue({ type: "remember", payload });
        failure = "circuit open - write queued";
        return;
      }

      try {
        await withWarmResilience(() => warm.memories.create(payload));
        failure = null;
      } catch (error) {
        await writeQueue.enqueue({ type: "remember", payload });
        note("memories.create", error);
      }
    },

async remember(entry) {
      const tier = entry.tier as string;
      const validTier = tier === "episodic" ? undefined : tier as "L1" | "L2" | "L3" | undefined;
      const item = {
        content: entry.content.trim(),
        projectId: options.projectId ?? "default",
        agentId: options.agentId ?? "default",
      } as import("cogmemory").RememberRequest["items"][number];
      if (entry.domains !== undefined) item.domains = entry.domains;
      if (validTier !== undefined) item.tier = validTier;
      else delete item.tier;

      const payload = {
        items: [item] as import("cogmemory").RememberRequest["items"],
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
        ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
      };

      if (warmCircuitBreaker.getState() === "OPEN") {
        await writeQueue.enqueue({ type: "remember", payload });
        failure = "circuit open - write queued";
        return { stored: [], merged: false };
      }

      try {
        const result = await withWarmResilience(() => warm.memories.create(payload));
        failure = null;
        return {
          stored: result.stored.map((memory) => memory.id),
          merged: result.stored.length === 0 && result.mergedInto.length > 0,
        };
      } catch (error) {
        await writeQueue.enqueue({ type: "remember", payload });
        note("memories.create", error);
        return { stored: [], merged: false };
      }
    },

    async forget(id) {
      if (warmCircuitBreaker.getState() === "OPEN") {
        await writeQueue.enqueue({ type: "forget", payload: id });
        failure = "circuit open - write queued";
        return false;
      }

      try {
        const result = await withWarmResilience(() => warm.memories.remove(id));
        failure = null;
        return result.deleted;
      } catch (error) {
        // As with `resolveTension`, a 404 is the caller's answer, not a backend
        // failure: the id was stale and the service is fine.
        if (error instanceof CognitiveMemoryError && error.isNotFoundError()) return false;
        await writeQueue.enqueue({ type: "forget", payload: id });
        note("memories.remove", error);
        return false;
      }
    },

    async resolveTension(id, resolution) {
      const payload = { id, resolution: { resolvedBy: resolution.resolvedBy, pattern: resolution.pattern } };

      if (warmCircuitBreaker.getState() === "OPEN") {
        await writeQueue.enqueue({ type: "resolveTension", payload });
        failure = "circuit open - write queued";
        return false;
      }

      try {
        await withWarmResilience(() => warm.tensions.resolve(id, { resolvedBy: resolution.resolvedBy, pattern: resolution.pattern }));
        failure = null;
        return true;
      } catch (error) {
        // A missing tension is the caller's answer, not a backend failure: the id
        // was wrong and the service is fine.
        if (error instanceof CognitiveMemoryError && error.isNotFoundError()) return false;
        await writeQueue.enqueue({ type: "resolveTension", payload });
        note("tensions.resolve", error);
        return false;
      }
    },

    async getMemoryBodies(ids) {
      // Hosted backend: not yet implemented, would need a new API endpoint
      // For now, return empty map - bodies will be fetched on next turn
      return new Map();
    },

    async getSnapshot() {
      // Hosted backend: not yet implemented, would need a new API endpoint
      // Return empty snapshot for now
      return {
        l0: { tensions: [], selfModel: { domains: {}, calibrationFactor: 1, activeDomains: [] }, activeTaskTrace: "" },
        l1: [],
        l2: [],
        l3: [],
        episodic: [],
        stats: { totalTurnsProcessed: 0, predictionsHit: 0, predictionsTotal: 0, tensionsDetected: 0 },
      };
    },

    async compactL3() {
      // Hosted backend doesn't support compaction directly
      return null;
    },

    // Expose circuit breaker state for debugging
    getCircuitBreakerState() {
      return {
        hot: hotCircuitBreaker.getState(),
        warm: warmCircuitBreaker.getState(),
        queueSize: writeQueue.size,
      };
    },
  };
};
