import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as nodePath from "node:path";
import type { LanguageModel, ModelMessage } from "ai";
import { generateText } from "ai";
import { detectMemoryTriggers, detectMissedTriggers } from "./memory-injection.js";
import { proceduralMemory } from "./procedural-memory.js";
import {
  createCodingTools,
  createJsonlSessionStore,
  orchestratorPrompt,
  runAgent,
  sessionUpdate,
  type HarnessEvent,
  type HarnessRunResult,
  type JsonlSessionStore,
  type MemoryInjectionReport,
  type ReasoningTraceEntry,
  type SessionTaskLedger,
  type WorkspaceSnapshot,
} from "not-another-harness";
import { createNodeEnvironment } from "not-another-harness/node";

import type { ResolvedModel } from "./model.js";
import type { PermissionMode } from "./permissions.js";
import {
  continuationStopNotice,
  createContinuationState,
  createLedgerContinuation,
  openLedgerWork,
} from "./auto-continue.js";
import { traceTurn } from "./telemetry-export.js";
import type { McpClient } from "./mcp/client.js";
import { formatTaskLedger } from "./task-ledger.js";
import { ratesFor } from "./rates.js";
import { resolveTurnSpendUsd } from "./budget.js";

/**
 * Per-request ceiling for one interactive turn, checked against the model's
 * context window. Generous on purpose: exceeding the window is fixable, so this
 * should compact rather than stop, and compaction is only worth doing when the
 * request is genuinely large.
 */
const TURN_CONTEXT_LIMIT = 180_000;

/**
 * How many past turns' undo checkpoints to retain in memory.
 *
 * See the comment next to the `undoHistory.push(...)` in `runTurn` for why this
 * exists: each checkpoint pins the full transcript of its turn, and an
 * unbounded stack is what takes a long session past available memory.
 */
const UNDO_HISTORY_CAP = 25;

/** Asks the user to approve a tool call and resolves with their answer. */
export type ApprovalPrompt = (question: string) => Promise<string>;

export type SessionState = {
  messages: ModelMessage[];
  system: string;
  cwd: string;
  tools: Record<string, unknown>;
  workspace: import("not-another-harness").ToolEnvironment;
  /**
   * The session's child pool, shared by direct delegation and by workflows.
   *
   * On the state rather than inside the tool factory because `/workflow` runs a
   * workflow from the terminal, and a second orchestrator would mean a second
   * concurrency pool the session's spend total does not account for.
   */
  orchestrator?: import("not-another-harness").Orchestrator;
  /** The repeatable sequences `/workflow` lists and runs. Absent in a sandbox. */
  workflows?: import("not-another-harness").WorkflowRegistry;
  activeFileChanges: Array<{ path: string; existed: boolean; content?: string; after: string }> | null;
  activeShellCommands: string[] | null;
  undoHistory: Array<TurnRecovery>;
  sessionBasePath: string | null;
  /**
   * A human-readable name for the session, set with `/session name <name>`.
   * Shown in `/session list` and the TUI sidebar instead of the opaque file id,
   * so a user resuming work can tell at a glance what each session is for.
   * Persisted in a `<file>.name.json` sidecar next to the transcript.
   */
  name: string | null;
  taskLedger: SessionTaskLedger | null;
  discoveredChecks: string[];
  store: JsonlSessionStore | null;
  model: ResolvedModel | null;
  providerStatus: string | null;
  /**
   * Set by `runTurn` when a turn ended for a reason the UI must show instead of
   * treating as a completion, and null otherwise. Rendered and cleared by
   * `flushStopNotice`.
   *
   * Required and null when unset, like every other piece of turn state here.
   * Optional in this file means a feature that is not installed — a
   * `setApprovalPrompt` a host never installs, a `store` there is no session —
   * and this one is always present. It is only ever empty.
   */
  stopNotice: string | null;
  /** Cumulative usage across turns (for /stats). */
  totalUsage: { inputTokens: number; outputTokens: number; totalTokens: number };
  /** Latest provider-reported input size, used as a current context estimate. */
  contextUsedTokens: number;
  contextUsageEstimated: boolean;
  /** Output tokens from the latest completed model step. */
  lastOutputTokens: number;
  turns: number;
  /** Cumulative prompt-cache read tokens across the session. */
  cacheReadTokens: number;
  /** Cumulative prompt-cache write tokens across the session. */
  cacheWriteTokens: number;
  /**
   * Cache hit rate of the most recent request, 0..1.
   *
   * The one number that says whether caching is working. A run that reads its
   * prefix back pays ~0.1x per token; one that rewrites it every step pays 1.25x.
   * Above ~0.9 is healthy, and a persistent low value means something in the
   * prefix is changing between steps.
   */
  cacheHitRate: number;
  /** Cumulative spend this session in USD, or 0 when rates are unknown. */
  spendUsd: number;
  /**
   * Explicit per-turn spend override in USD, or null to use the context-scaled
   * default. Set by `/budget`.
   */
  /**
   * Explicit per-turn spend ceiling in USD, or null for none.
   *
   * Null is the normal state, and it means the turn runs until the task is done,
   * the context window is full, or the human interrupts. See `budget.ts` for why
   * nothing is picked automatically.
   */
  turnSpendLimitUsd: number | null;
  /**
   * Explicit per-turn step ceiling, or null for none.
   *
   * Null is the normal state and matches the harness default: a turn runs until
   * the model says it is done, the window fills, or a human interrupts. Set one
   * only if you want an unattended run bounded — nothing here picks a number.
   */
  turnStepLimit: number | null;
  /** Approval policy for mutating tools (edit/write/bash). */
  permissions: PermissionMode;
  /**
   * Lets a host UI answer approval prompts itself. The alternate-screen TUI
   * must use this: the readline fallback cannot read stdin while the TUI owns
   * it in raw mode, and the unanswered prompt hangs the whole run.
   */
  setApprovalPrompt?: (prompt: ApprovalPrompt | null) => void;
  /**
   * Installs a handler for delegated children's progress, and clears it with
   * `null`. A host UI that renders it calls this; one that does not leaves the
   * children silent, which is the bug this exists to close — the parent showed
   * a single pending `delegate_task` and nothing else until the finished diff
   * came back, so a fan-out that took minutes read as a hang.
   */
  setChildEventHandler?: (handler: import("./delegation.js").ChildEventHandler | null) => void;
  /** Read by the orchestrator on every child event, so a late handler still sees them. */
  childEventHandler?: import("./delegation.js").ChildEventHandler;
  /** Rolling record of what memory injected into each turn's prompt. */
  memoryInjectionLog?: import("./memory-injection.js").MemoryInjectionLog;
  /**
   * Called after the active session is replaced. The TUI uses it to rebuild the
   * transcript pane, which is otherwise only seeded once at startup.
   */
  onSessionSwitch?: (messages: ModelMessage[]) => void;
  /** Display label for the working dir (e.g. remote sandbox name). */
  sandboxCwd?: string;
  /**
   * Directory the file tools are confined to. Normally the enclosing git
   * repository rather than `cwd`, so a monorepo package is not a pen.
   */
  workspaceRoot?: string;
  /** Tear down a remote sandbox (no-op for local sessions). */
  destroySandbox?: () => Promise<void>;
  /**
   * The memory backend for this session.
   *
   * Either the in-process engine over SQLite or the hosted service, behind
   * `SessionMemory` — the field name is the concept, not the class. Swapping it
   * is what `/cogmem` does, and the recall tool reads it through a getter so it
   * follows the swap.
   */
  cognitiveMemory?: import("./memory-backend.js").SessionMemory;
  /**
   * Why memory is not what the config asked for, printed once at startup.
   *
   * Set when hosted memory is enabled but unreachable, or when it is in use. A
   * silent fallback looks exactly like working memory until a fact fails to
   * survive a restart.
   */
  memoryNote?: string;
  /**
   * The Studio this session reports to, if one is running.
   *
   * Resolved once, when the session is built, because that is when "is there a
   * dashboard listening" is worth asking — per turn it would be a file read per
   * turn for a session that outlives most Studios. Null means telemetry is off,
   * and a turn then behaves exactly as it did before any of this existed.
   */
  studio?: import("./telemetry-export.js").StudioTelemetry | null;
  /** The Gateway this session reports to, if one is running. */
  gateway?: import("./telemetry-export.js").StudioTelemetry | null;

  /** Connected MCP client, when this session is running against a remote runtime. */
  mcpClient?: McpClient | null;

  /** Tool calls made in the current turn (for trajectory prediction). */
  recentToolCalls?: Array<{ name: string; input?: Record<string, unknown> }>;

  /** Reasoning trace for the current turn (thought → action → observation). */
  reasoningTrace?: Array<{
    step: number;
    thought: string;
    action: { tool: string; input: unknown } | null;
    observation: string | null;
  }>;

  /** Procedural memory suggestions for workflow creation. */
  proceduralSuggestions?: string[];
};

export type StepRecovery = {
  step: number;
  before: WorkspaceSnapshot | null;
  after: WorkspaceSnapshot | null;
  changedPaths: string[];
  beforeTouchedFingerprints: Record<string, string>;
  afterTouchedFingerprints: Record<string, string>;
  snapshotAvailable: boolean;
  snapshotReason?: string;
  fileChanges: Array<{ path: string; existed: boolean; content?: string; after: string }>;
  shellCommands: string[];
  messagesBefore: ModelMessage[];
  ledgerBefore: SessionTaskLedger | null;
};

export type TurnRecovery = {
  steps: StepRecovery[];
  changes: Array<{ path: string; existed: boolean; content?: string; after: string }>;
  messages: ModelMessage[];
  ledgerBefore: SessionTaskLedger | null;
};

type ActiveStepSnapshot = {
  step: number;
  before: WorkspaceSnapshot | null;
  fileChangeOffset: number;
  messagesBefore: ModelMessage[];
  ledgerBefore: SessionTaskLedger | null;
  shellCommands: string[];
};

export type TurnHooks = {
  onEvent?: (event: HarnessEvent) => void;
  signal?: AbortSignal;
};

/**
 * Split a turn's context into the part that is cached and the part that is not.
 *
 * The system prompt is the first thing in every request and the anchor for prefix
 * caching, so a single changed byte in it invalidates the *entire* cached prefix:
 * system, tool schemas, and the whole transcript behind them. The whole request is
 * then re-read at full price, which for a cached token is roughly 10x what the
 * same request costs when the prefix hits.
 *
 * The task ledger and the memory injection both used to live here. Both change
 * from turn to turn, so every turn whose ledger or injection differed from the
 * last one started cold. Measured on a real session: turns that left the ledger
 * alone hit 87-96% cache, and one turn billed 599,127 input tokens to read 288 of
 * them back — 0.05%. Nothing about that turn was unusual except that it touched
 * the task ledger.
 *
 * They are state, not instructions, so the tail is where they belong anyway. The
 * model reads a current plan better as the most recent thing in the conversation
 * than as a system-level assertion written once at the start, and the cost of them
 * changing drops from re-reading the whole transcript to one new message.
 *
 * Returned rather than inlined so the invariant is directly testable: the system
 * half must be byte-identical across turns no matter what the ledger does.
 */
export const composeTurnRequest = (
  state: Pick<SessionState, "system" | "tools" | "taskLedger">,
  prompt: string,
  injectionText: string,
): { system: string; prompt: string } => {
  const staticContext = [
    "Task tracking: For substantial multi-step work, call task_ledger discover_checks before editing. Save a plan using exact discovered executable acceptance commands. Update progress as you work, run each check through task_ledger run_check, repair failures and rerun, and mark completed only when all steps are complete and every check has an actual zero exit code. The task_ledger tool result is the latest source of task status during this run.",
    state.tools.remember
      ? `Memory: When the user states a fact meant to hold from now on — where something is deployed, a path, a convention, a host, a constraint — or corrects one you were told before, record it with the remember tool, and pass the id it corrects in \`replaces\` so the stale one is retired rather than left beside it. When they tell you to remember something, do it there and then, in the same turn, and say what you stored. If the tool reports it was not stored, say that plainly instead of letting the conversation carry on as though it were. Do not save what only matters to this turn, and do not save what the repository already says.`
      : "",
    state.tools.run_workflow
      ? `Workflows: Some sequences are written down and run the same way every time. Before assembling a multi-step sequence out of tool calls, check list_workflows — if a workflow covers the request, run it by name with run_workflow rather than improvising the same steps. A workflow already delegates its own sub-agents where the work needs judgement, so do not re-delegate the parts it covers. When the user describes a sequence they want repeated from now on, say that /workflow new <description> is how they get one, and offer to build it.`
      : "",
    state.tools.delegate_task
      ? `Delegation: There are four ways to hand work to a child, and the cheapest one is the one to reach for first.\n\ndelegate_explore is a child that cannot edit: it has no edit or write tool, so it has no way to change a file on purpose. It does have a shell, and it should use one — a child that can run the test, the script, or the git command can check its own answer instead of reporting a plausible guess, and its commands go through the same approval prompt as yours. Its searching never enters your context, so it is far cheaper than running the same reads yourself, and it is the right tool for anything that is finding something out rather than changing something: where a behaviour lives, how a call path flows, whether a pattern is used elsewhere, what a module exposes. Use it before you start editing anything. Set depth quick when one search would answer it and thorough when you want the answer verified.\n\ndelegate_explores is that same child asked several independent questions at once. Reach for it the moment a question splits into parts that do not depend on each other — three call paths traced together is one call rather than three you wait for in turn.\n\ndelegate_task and delegate_tasks are for children that actually change files, each in its own isolated worktree. When you have a plan whose parts are independent of each other, spin up sub-agents for them instead of doing the work one piece at a time: pass the whole plan to delegate_tasks and they run concurrently; use delegate_task for a single independent subtask.\n\nA child starts from a snapshot of your current working state, including uncommitted and untracked files, so it can build on work you have already done — and it cannot see anything you change after it starts, so do not delegate work that depends on a later edit or on another child's result. Children share no history with you, so each task must restate its own context and acceptance criteria. Every child's diff comes back for you to review and integrate deliberately; nothing is merged automatically. If the parts of a plan depend on each other, do the dependent one yourself rather than delegating it.\n\n${orchestratorPrompt({ concurrency: 3, isolation: "temporary Git worktree" })}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const dynamicContext = [
    state.taskLedger && state.taskLedger.status !== "completed"
      ? `Current durable task ledger:\n${formatTaskLedger(state.taskLedger)}`
      : "",
    injectionText,
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    system: staticContext ? `${state.system}\n\n${staticContext}` : state.system,
    // The user's ask stays last, so the harness-generated preamble reads as
    // context for it rather than a substitute for it.
    prompt: dynamicContext ? `${dynamicContext}\n\n---\n\n${prompt}` : prompt,
  };
};

/** The prompt block for one turn, and the report `/memory` logs it from. */
export type ResolvedInjection = {
  text: string;
  report: MemoryInjectionReport;
  /** Promise that resolves when triggered memory bodies are ready for late injection. */
  bodiesPromise?: Promise<Map<string, string>>;
};

const NO_INJECTION: ResolvedInjection = {
  text: "",
  report: { text: "", entries: [], totalTokens: 0, truncated: false },
};

/**
 * Ask the backend what this turn should be told, before the request is built.
 *
 * Split out of `runTurn` because that function is synchronous and returns a
 * handle, and the hosted backend cannot answer without a round trip. The
 * alternative — making `runTurn` async — would push a memory failure into every
 * caller, including the ones that never touch memory, so the wait lives where
 * the decision does.
 *
 * Contained for the same reason the adapters contain their own failures: a
 * backend that throws here would otherwise take down a turn before the model was
 * ever called, and an empty prompt is a worse turn rather than a failed one.
 */
export const resolveInjection = async (
  state: Pick<SessionState, "cognitiveMemory" | "memoryInjectionLog" | "messages">,
  prompt: string,
): Promise<ResolvedInjection> => {
  const memory = state.cognitiveMemory;
  if (!memory) return NO_INJECTION;
  try {
    const forced = await detectMemoryTriggers(memory, prompt, state.messages);
    const report = await memory.planInjection({ userMessage: prompt, forceFull: forced });
    state.memoryInjectionLog?.record(report);

    // Async-fetch bodies for triggered memories whose bodies weren't included inline.
    // This keeps TTFT low: the index goes in the prompt now, bodies arrive later via steer().
    const bodylessTriggeredIds = report.entries
      .filter((e) => e.body === undefined && (e.reason === "trigger" || forced.includes(e.id)))
      .map((e) => e.id);

    return {
      text: report.text,
      report,
      ...(bodylessTriggeredIds.length > 0
        ? { bodiesPromise: memory.getMemoryBodies(bodylessTriggeredIds) }
        : {}),
    };
  } catch (error) {
    if (process.env.NAH_MEMORY_DEBUG === "1") {
      console.log(`  [memory] injection failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return NO_INJECTION;
  }
};

/**
 * A stable id for this conversation, so the service can group what it learns.
 *
 * Derived from the session file rather than generated, because resuming a session
 * should not look like a second conversation to the service — the memories
 * belong to the same thread of work.
 */
const sessionIdFor = (state: Pick<SessionState, "store" | "sessionBasePath">): string => {
  const path = state.store?.path ?? state.sessionBasePath;
  const stem = path ? nodePath.basename(path).replace(/\.jsonl$/, "") : "";
  return stem ? `nah-${stem}` : `nah-${process.pid}`;
};

/** Sidecar file for a session's display name, next to its transcript. */
export const sessionNameFile = (path: string): string => `${path}.name.json`;

/** The name a user gave this session, or null when it is still just an id. */
export const loadSessionName = async (store: JsonlSessionStore): Promise<string | null> => {
  try {
    const parsed = JSON.parse(await fs.readFile(sessionNameFile(store.path), "utf8"));
    return typeof parsed.name === "string" && parsed.name.length > 0 ? parsed.name : null;
  } catch {
    return null;
  }
};

/** Persist a display name for this session, replacing any previous one. */
export const saveSessionName = async (store: JsonlSessionStore, name: string): Promise<void> => {
  await fs.mkdir(nodePath.dirname(sessionNameFile(store.path)), { recursive: true });
  await fs.writeFile(sessionNameFile(store.path), `${JSON.stringify({ name }, null, 2)}\n`, "utf8");
};

/** Derive a session name from the first user prompt, or null when there is nothing usable. */
export const nameFromPrompt = (prompt: string): string | null => {
  const name = prompt
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[^a-zA-Z0-9 _.-]/g, "")
    .replace(/\.+$/, "")
    .slice(0, 64)
    .trim();
  return name.length > 0 ? name : null;
};

/**
 * Run one agent turn on top of the session's current messages, then fold the
 * transcript back into state and persist the delta (Pi-style branch append).
 *
 * The caller consumes `events` (unbounded queue — consumption is optional);
 * `done` resolves with the turn result either way. `steer`/`followUp` let the
 * user send input while the turn is still in flight; both land at the next step
 * boundary rather than cutting off the model call that is currently streaming.
 */
export const runTurn = async (
  state: SessionState,
  prompt: string,
  hooks: TurnHooks = {},
  injection?: ResolvedInjection,
): Promise<{
  events: AsyncIterable<HarnessEvent>;
  done: Promise<HarnessRunResult>;
  steer: (text: string) => boolean;
  followUp: (text: string) => boolean;
  pending: () => { steer: readonly string[]; followUp: readonly string[] };
}> => {
  if (!state.model) {
    throw new Error("No model is configured. Set a provider API key, then choose a model with /model <provider:model-id>.");
  }

  /**
   * Auto-compact when the transcript exceeds the token threshold, so long runs
   * don't blow past the context window mid-turn.
   */
  const estimatedTokens = state.messages.reduce((sum, m) => {
    const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: { type?: string; text?: string }) => p.type === "text" ? (p.text ?? "") : "").join("") : "";
    return sum + Math.ceil(text.length / 4);
  }, 0);
  if (estimatedTokens > AUTO_COMPACT_THRESHOLD_TOKENS && state.messages.length >= 4) {
    const compacted = await smartCompactSession({
      messages: state.messages,
      model: state.model.model,
      system: state.system,
      preview: false,
      smart: true,
    });
    if (compacted) {
      await state.store?.replace(compacted.messages);
      state.messages = compacted.messages;
    }
  }

  const before = state.messages.length;
  /** The agent may name the session itself via name_session; if it does not, name it from the first prompt. */
  const firstTurn = state.turns === 0;
  const previousMessages = [...state.messages];
  const ledgerBefore = state.taskLedger ? structuredClone(state.taskLedger) : null;
  const fileChanges: Array<{ path: string; existed: boolean; content?: string; after: string }> = [];
  const stepRecoveries: StepRecovery[] = [];
  const previouslyTouchedPaths = new Set<string>();
  let activeStep: ActiveStepSnapshot | null = null;
  state.activeFileChanges = fileChanges;
  state.activeShellCommands = null;
  // Memory injection is decided here, not by the model: an identifier the user
  // named that is absent from the transcript earns its memory's full body, and
  // everything else appears as a one-line index entry. Awaited by the caller and
  // handed in, because the hosted backend has to ask a server before the
  // request can be composed — see `resolveInjection`.
  const injectionText = injection?.text ?? "";

  const { system, prompt: requestPrompt } = composeTurnRequest(state, prompt, injectionText);

  /**
   * Whether this run may be talked back into working.
   *
   * Created per run, because the question it answers — "did anything happen
   * since this run last stopped" — is about this run. See `auto-continue.ts`
   * for why the task ledger is the thing a stop is checked against.
   */
  const continuation = createContinuationState();
  const shouldContinue = createLedgerContinuation({
    ledger: () => state.taskLedger,
    state: continuation,
  });

  /**
   * Prices for this turn, or null when the model cannot be priced.
   *
   * Null is not a failure to compute, it is the answer for a free route. The
   * harness then carries no dollar rail at all, so nothing is invented for a
   * model the user is not billed for and `maxSpendUsd` stays inert instead of
   * quietly sizing a budget on a guess.
   */
  const turnRates = ratesFor(state.model.modelId);

  const run = runAgent({
    model: state.model.model,
    // Enables Anthropic-style prompt-cache breakpoints. Safe and worthwhile
    // because it only *marks* the prefix; nothing is rewritten, so thinking
    // signatures stay valid.
    cacheProvider: state.model.provider,
    // 1h, not 5m. The cache lifetime runs from the *start* of the request that
    // writes or reads it, so a step that spends four minutes streaming burns four
    // minutes of a five-minute window and the next request starts cold. Long
    // agent steps are exactly the case 5m is wrong for; 1h writes cost 2x
    // instead of 1.25x and break even after two reads.
    cacheTtl: "1h",
    // Let the API clear old tool results for us. Triggers well below our own
    // compaction threshold, because the cost is the repeated replay of a
    // transcript that never grows large enough to trip that threshold.
    // Provider-agnostic transcript bounding. No-op when reasoning is present,
    // so Anthropic still prefers server-side editing, which is safer there.
    pruneToolResults: { keepRecentToolCalls: 6 },
    contextEditing: {
      triggerTokens: 40_000,
      keepToolUses: 6,
      excludeTools: ["read", "edit", "write"],
    },
    // Money, not tokens. A cached token costs a tenth of a fresh one, so a token
    // count charges a well-cached run at ~10x its real cost and fires on harness
    // efficiency rather than on money spent.
    ...(turnRates ? { rates: turnRates } : {}),
    // No ceiling unless the user asked for one. `0` is the harness's "no budget",
    // and it is the default because a turn that stops mid-task for money the user
    // never agreed to spend is worse than one that runs long.
    maxSpendUsd: resolveTurnSpendUsd(state.turnSpendLimitUsd),
    // Unbounded unless the user asked for a ceiling. See `turnStepLimit`.
    ...(state.turnStepLimit === null ? {} : { maxSteps: state.turnStepLimit }),
    // The model's window. Exceeding it is fixable — compaction shrinks the
    // request — so this triggers compaction, and only stops a run when even a
    // compacted request cannot fit.
    maxContextTokens: TURN_CONTEXT_LIMIT,
    // A run that stops with the plan still open is a run that stopped early.
    // The model narrating its next move and then not making it is the normal
    // way a long task dies here, and the ledger is the only thing that knows
    // whether it happened. See `auto-continue.ts`.
    shouldContinue,
    system,
    prompt: requestPrompt,
    messages: state.messages,
    tools: state.tools,
    abortSignal: hooks.signal,
    onStepStart: async (step, messages) => {
      let before: WorkspaceSnapshot | null = null;
      try {
        before = state.workspace.snapshot && state.workspace.restoreSnapshot
          ? await state.workspace.snapshot()
          : null;
      } catch { before = null; }
      const startedStep: ActiveStepSnapshot = {
        step,
        before,
        fileChangeOffset: fileChanges.length,
        messagesBefore: messages,
        ledgerBefore: state.taskLedger ? structuredClone(state.taskLedger) : null,
        shellCommands: [],
      };
      activeStep = startedStep;
      state.activeShellCommands = startedStep.shellCommands;
    },
    onStepFinish: async (_step, _messages) => {
      const finishedStep = activeStep;
      if (!finishedStep) return;
      let after: WorkspaceSnapshot | null = null;
      try {
        after = state.workspace.snapshot && state.workspace.restoreSnapshot
          ? await state.workspace.snapshot()
          : null;
      } catch { after = null; }
      const recovery = makeStepRecovery(finishedStep, after, fileChanges.slice(finishedStep.fileChangeOffset), previouslyTouchedPaths);
      stepRecoveries.push(recovery);
      recovery.changedPaths.forEach((path) => previouslyTouchedPaths.add(path));
      if (activeStep === finishedStep) {
        activeStep = null;
        state.activeShellCommands = null;
      }
    },
  });

  let result: HarnessRunResult;
  let assistantText = "";
  const done = (async () => {
    result = await run.result;
      const unfinishedStep = activeStep as ActiveStepSnapshot | null;
      if (unfinishedStep) {
        let after: WorkspaceSnapshot | null = null;
        try {
          after = state.workspace.snapshot && state.workspace.restoreSnapshot
            ? await state.workspace.snapshot()
            : null;
        } catch { after = null; }
        const recovery = makeStepRecovery(unfinishedStep, after, fileChanges.slice(unfinishedStep.fileChangeOffset), previouslyTouchedPaths);
        stepRecoveries.push(recovery);
        recovery.changedPaths.forEach((path) => previouslyTouchedPaths.add(path));
      }
      activeStep = null;
      state.activeFileChanges = null;
      state.activeShellCommands = null;
      state.undoHistory.push({ steps: stepRecoveries, changes: fileChanges, messages: previousMessages, ledgerBefore });
      // Cap undo history so old message snapshots can be garbage collected.
      //
      // Each checkpoint holds a full copy of the transcript at turn start plus
      // per-step message snapshots, and a long session pushes one per turn.
      // Nothing prunes them except `/undo` (which only ever reads the last
      // entry) and `/clear`, so they accumulate until the process runs out of
      // memory. A user who has been working for hours can hit this silently —
      // the terminal becomes unresponsive and the only signal is the OS
      // killing the process.
      //
      // 25 turns is far more than any interactive undo session needs: `/undo`
      // walks back one turn at a time and a user rarely wants to unwind more
      // than a handful. Beyond that the checkpoints describe work the user has
      // already moved past, and keeping them costs memory that belongs to the
      // live transcript instead.
      if (state.undoHistory.length > UNDO_HISTORY_CAP) {
        state.undoHistory = state.undoHistory.slice(-UNDO_HISTORY_CAP);
      }
    // A held tool call ends the run; it is not a finish. Recorded here, where
    // the result is first in hand, because `done` resolves to the result and
    // every host currently ignores that value.
    //
    // The continuation notice is the other half of the same idea: a run that
    // was talked back into working and then stopped with the plan open is a
    // run that stopped early, and the transcript says nothing about that on
    // its own.
    state.stopNotice =
      describeStop(result) ??
      continuationStopNotice({
        continuations: result.continuations,
        declined: continuation.declined,
        work: openLedgerWork(state.taskLedger),
        completed: result.reason === "completed",
      });
    state.messages = [...result.messages];
    foldTurnIntoState(state, result);
    if (state.store) {
      // The harness owns the append-vs-replace decision, because getting it wrong
      // loses the middle of a conversation without throwing. See `sessionUpdate`.
      const update = sessionUpdate(before, result);
      if (update.mode === "replace") await state.store.replace(update.messages);
      else await state.store.append(update.messages);
    }
    // Written after the transcript so a crash between the two leaves counters
    // that are behind the messages, never ahead of them.
    await saveUsage(state);
    // If the agent did not name the session itself, derive a name from the first
    // prompt so every persisted session has a label a user can recognize.
    if (firstTurn && state.store && !state.name) {
      const name = nameFromPrompt(prompt);
      if (name) {
        state.name = name;
        await saveSessionName(state.store, name).catch(() => undefined);
      }
    }
    assistantText = result.messages
      .filter((m) => m.role === "assistant")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    return result;
  })();

  // Check for procedural memory suggestions after turn completes
  if (state.turns > 0) {
    const suggestions = proceduralMemory.checkForSuggestions(state.turns);
    if (suggestions.length > 0) {
      // Store suggestions for next turn display
      state.proceduralSuggestions = suggestions;
    }
  }

  /**
   * Captured before the turn runs, not read per event: awaiting inside the
   * event loop lets the turn settle underneath it, so `state.turns` had already
   * advanced and every record after the first was stamped with the next turn.
   */
  const turnNumber = state.turns + 1;

  // Initialize reasoning trace for this turn (when task_ledger is active)
  if (state.taskLedger) {
    state.reasoningTrace = [];
  }

  // Collect tool calls and file paths for trajectory prediction
  const recentToolCalls: Array<{ name: string; input?: Record<string, unknown> }> = [];
  const recentFilePaths: string[] = [];

  const events = (async function* () {
    let toolCallOccurred = false;
    let lateBodiesInjected = false;

    // Wait for late memory bodies and inject via steer if they arrive before first tool call
    if (injection?.bodiesPromise) {
      (async () => {
        try {
          const bodies = await injection.bodiesPromise;
          if (bodies && bodies.size > 0 && !toolCallOccurred && !lateBodiesInjected) {
            // Build injection text for late bodies
            let lateText = "";
            for (const [id, body] of bodies) {
              lateText += `\n### Late Memory Body (triggered)\n${body}\n`;
            }
            if (lateText) {
              run.steer(lateText);
              lateBodiesInjected = true;
            }
          }
        } catch {
          // Ignore late body injection errors
        }
      })();
    }

    for await (const event of run.events) {
      // Collect tool calls for trajectory prediction
      if (event.type === "tool-call") {
        toolCallOccurred = true;
        recentToolCalls.push({ name: event.toolName, input: event.input as Record<string, unknown> });
        // Record for procedural memory pattern detection
        proceduralMemory.recordToolCall({ name: event.toolName, input: event.input as Record<string, unknown>, timestamp: Date.now() });
        // Extract file paths from tool input
        if (event.input && typeof event.input === "object") {
          const input = event.input as Record<string, unknown>;
          for (const key of ["path", "file_path", "filePath"]) {
            const val = input[key];
            if (typeof val === "string") recentFilePaths.push(val);
          }
        }
        // Record action for reasoning trace when task_ledger is active
        if (state.taskLedger && state.reasoningTrace) {
          state.reasoningTrace.push({
            step: event.step,
            thought: "",
            action: { tool: event.toolName, input: event.input },
            observation: null,
          });
        }
      }

      // Accumulate thought (text-delta) for reasoning trace
      if (event.type === "text-delta" && state.taskLedger && state.reasoningTrace) {
        const lastEntry = state.reasoningTrace[state.reasoningTrace.length - 1];
        if (lastEntry) {
          lastEntry.thought += event.text;
        }
      }

      // Record observation for reasoning trace
      if (event.type === "tool-result" && state.taskLedger && state.reasoningTrace) {
        const lastEntry = state.reasoningTrace[state.reasoningTrace.length - 1];
        if (lastEntry) {
          lastEntry.observation = event.output;
        }
      }

      /**
       * Per-step accounting, written as it happens.
       *
       * End-of-turn totals cannot explain a surprising number: a turn reporting
       * 553k processed may have been 27 requests replaying a transcript, with
       * the largest single request only 36.6k. Keeping each step's request size
       * and cache composition on disk is what makes that answerable later,
       * rather than by reconstructing it from the transcript by hand.
       */
      if (event.type === "step-finish" && state.store) {
        try {
          await state.store.appendStepUsage({
            turn: turnNumber,
            step: event.step,
            inputTokens: event.usage.inputTokens,
            outputTokens: event.usage.outputTokens,
            totalTokens: event.usage.totalTokens,
            requestTokens: event.request?.totalInputTokens ?? 0,
            freshInputTokens: event.request?.freshInputTokens ?? 0,
            cachedInputTokens: event.request?.cachedInputTokens ?? 0,
            cacheCreationInputTokens: event.request?.cacheCreationInputTokens ?? 0,
            hitRate: event.request?.hitRate ?? 0,
            estimated: event.usage.estimated === true,
          });
        } catch {
          // Accounting must never fail a turn.
        }
      }
      hooks.onEvent?.(event);
      yield event;
    }
    // Trajectory prefetch hook: after all turn events have been processed,
    // call postTurnAsync with recentToolCalls/recentFilePaths so CognitiveMemory
    // can predict the next turn's trajectory and pre-promote prefetchMemoryIds
    // to L1 before the next turn.
    if (state.cognitiveMemory) {
      void state.cognitiveMemory.postTurnAsync({
        userMessage: prompt,
        assistantResponse: assistantText,
        sessionId: sessionIdFor(state),
        recentToolCalls,
        recentFilePaths,
      }).catch(() => undefined);
    }
    // Persist reasoning trace so it survives across sessions. Only meaningful
    // when task_ledger was active (trace only exists then).
    if (state.reasoningTrace && state.reasoningTrace.length > 0 && state.store) {
      void state.store.saveReasoningTrace(state.reasoningTrace).catch(() => undefined);
    }
  })();

  // Traced on the way out, from the same events the transcript is being rendered
  // from. Attached here rather than by the TUI and the REPL separately because
  // there are three ways to run a turn and forgetting one produces a session that
  // mysteriously does not appear in the dashboard.
  return {
    events: state.studio
      ? traceTurn(state.studio, events, { prompt, ...(state.model?.spec ? { model: state.model.spec } : {}) })
      : events,
    done,
    steer: run.steer,
    followUp: run.followUp,
    pending: run.pending,
  };
};

/**
 * Point the in-memory counters at whatever session is now active.
 *
 * Called after `/session` and `/branch` swap `state.store`. The alternative —
 * leaving the counters alone — makes `/stats` and the prompt footer report the
 * session you just navigated away from, against the transcript you are now
 * looking at.
 */
export const adoptUsage = async (state: SessionState): Promise<void> => {
  const usage = (await state.store?.loadUsage()) ?? null;
  if (!usage) {
    await resetUsage(state);
    return;
  }
  state.turns = usage.turns;
  state.totalUsage = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
  state.contextUsedTokens = usage.contextUsedTokens;
  state.contextUsageEstimated = usage.contextUsageEstimated;
  state.lastOutputTokens = usage.lastOutputTokens;
  state.cacheReadTokens = usage.cacheReadTokens ?? 0;
  state.cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  state.spendUsd = usage.spendUsd ?? 0;
};

/** Reset the cumulative counters and push the zeroed state to the store. */
export const resetUsage = async (state: SessionState): Promise<void> => {
  state.turns = 0;
  state.totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  state.contextUsedTokens = 0;
  state.contextUsageEstimated = false;
  state.lastOutputTokens = 0;
  state.cacheReadTokens = 0;
  state.cacheWriteTokens = 0;
  state.cacheHitRate = 0;
  state.spendUsd = 0;
  await saveUsage(state);
};

/** Write the current counters so a later process can resume reporting them. */
export const saveUsage = async (state: SessionState): Promise<void> => {
  if (!state.store) return;
  try {
    await state.store.saveUsage({
      turns: state.turns,
      inputTokens: state.totalUsage.inputTokens,
      outputTokens: state.totalUsage.outputTokens,
      totalTokens: state.totalUsage.totalTokens,
      contextUsedTokens: state.contextUsedTokens,
      contextUsageEstimated: state.contextUsageEstimated,
      lastOutputTokens: state.lastOutputTokens,
      cacheReadTokens: state.cacheReadTokens,
      cacheWriteTokens: state.cacheWriteTokens,
      spendUsd: state.spendUsd,
    });
  } catch {
    // Stats are cosmetic next to the transcript, which is already saved. A
    // failure here must not fail the turn.
  }
};

/**
 * Token totals as the provider counted them.
 *
 * The harness reports `inputTokens` as the *uncached* remainder of a prompt,
 * because that is the part billed at the full input rate — the cached prefix is
 * billed separately, at its own rate. Providers do not report it that way.
 * OpenRouter's `prompt_tokens` is the whole prompt, cached prefix included,
 * and its `total_tokens` is that plus the completion; Anthropic's input tokens
 * behave the same way. Counting only the remainder therefore under-reports
 * every request by the size of its cache — on a long run that is most of the
 * prompt — and the gap widens with every step that reads the prefix back.
 *
 * One place adds the two halves back together, so the panel, the status line
 * and `/stats` cannot drift apart from each other or from the provider.
 */
export type ProviderTokenTotals = {
  /** Prompt tokens, cache included: the provider's `prompt_tokens`. */
  promptTokens: number;
  /** The uncached remainder of the prompt — the part billed at the full rate. */
  freshInputTokens: number;
  /** Completion tokens: the provider's `completion_tokens`. */
  outputTokens: number;
  /** Prompt plus completion: the provider's `total_tokens`. */
  totalTokens: number;
};

/** A counter that is missing or corrupt reads as zero rather than NaN. */
const finiteCount = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

export const providerTokenTotals = (state: SessionState): ProviderTokenTotals => {
  const freshInputTokens = finiteCount(state.totalUsage.inputTokens);
  const promptTokens =
    freshInputTokens + finiteCount(state.cacheReadTokens) + finiteCount(state.cacheWriteTokens);
  const outputTokens = finiteCount(state.totalUsage.outputTokens);
  return {
    promptTokens,
    freshInputTokens,
    outputTokens,
    totalTokens: promptTokens + outputTokens,
  };
};

/**
 * The line a UI must show for a stop that is not a finish, or null for a
 * normal one.
 *
 * A held call ends the run by necessity: the SDK emits no tool result for a
 * blocked call, so the next request would carry a tool call with nothing
 * matching it. Nothing in nah answers the hold, and rendering that as an
 * ordinary completion is the one failure the screen cannot explain — the task
 * looks finished and is not. Named rather than thrown, because the SDK
 * documents awaiting-approval as a normal stop a caller may answer or decline,
 * and an error would misreport it.
 */
export const describeStop = (result: HarnessRunResult): string | null => {
  if (result.reason !== "awaiting-approval") return null;
  const held = [...new Set((result.pendingApprovals ?? []).map((p) => p.toolName))];
  const list = held.length > 0 ? held.join(", ") : "a tool call";
  return `Stopped — awaiting approval for ${list}. nah does not implement that gate, so the run cannot continue.`;
};

/**
 * Renders a pending stop notice through `write` and clears it.
 *
 * One owner for the clear, because the notice has to be shown exactly once per
 * stop and the hosts do not otherwise know the value matters: the TUI renders a
 * transcript, the print mode streams it, the REPL echoes it, and each awaits
 * `done` for the result alone. A run that stopped short is a different thing
 * from a run that finished, and no one of them had a reason to say so.
 */
export const flushStopNotice = (state: SessionState, write: (line: string) => void): void => {
  if (!state.stopNotice) return;
  write(state.stopNotice);
  state.stopNotice = null;
};

const foldTurnIntoState = (state: SessionState, result: HarnessRunResult): void => {
  state.turns += 1;
  state.totalUsage.inputTokens += result.usage.inputTokens;
  state.totalUsage.outputTokens += result.usage.outputTokens;
  state.totalUsage.totalTokens += result.usage.totalTokens;
  state.cacheReadTokens += result.usage.cachedInputTokens ?? 0;
  state.cacheWriteTokens += result.usage.cacheCreationInputTokens ?? 0;
  state.spendUsd += result.usage.spendUsd ?? 0;
};

const makeStepRecovery = (
  active: ActiveStepSnapshot,
  after: WorkspaceSnapshot | null,
  fileChanges: StepRecovery["fileChanges"],
  previouslyTouchedPaths: Set<string>,
): StepRecovery => {
  const before = active.before;
  const snapshotAvailable = before?.complete === true && after?.complete === true;
  const changedPaths = snapshotAvailable
    ? [...new Set([...Object.keys(before.entries), ...Object.keys(after.entries)])].filter((path) => JSON.stringify(before.entries[path]) !== JSON.stringify(after.entries[path]))
    : [];
  const trackedPaths = new Set([...previouslyTouchedPaths, ...changedPaths]);
  const fingerprints = (snapshot: WorkspaceSnapshot | null): Record<string, string> => {
    if (!snapshot || !snapshotAvailable) return {};
    return Object.fromEntries([...trackedPaths].map((path) => [path, snapshot.entries[path]
      ? createHash("sha256").update(JSON.stringify(snapshot.entries[path])).digest("hex")
      : "missing"]));
  };
  const retainEntries = (snapshot: WorkspaceSnapshot | null): WorkspaceSnapshot | null => {
    if (!snapshot || !snapshotAvailable) return null;
    const entries: WorkspaceSnapshot["entries"] = {};
    for (const path of changedPaths) {
      const entry = snapshot.entries[path];
      if (entry) entries[path] = entry;
    }
    return { ...snapshot, entries };
  };
  return {
    step: active.step,
    before: retainEntries(before),
    after: retainEntries(after),
    changedPaths,
    beforeTouchedFingerprints: fingerprints(before),
    afterTouchedFingerprints: fingerprints(after),
    snapshotAvailable,
    ...(!snapshotAvailable ? { snapshotReason: before?.reason ?? after?.reason ?? "workspace does not support complete snapshots" } : {}),
    fileChanges,
    shellCommands: [...active.shellCommands],
    messagesBefore: active.messagesBefore,
    ledgerBefore: active.ledgerBefore,
  };
};

/**
 * Load prior messages and counters into the session (for --continue / --session).
 *
 * Both halves matter. The messages are the transcript the model continues from;
 * the counters are what `/stats` and the prompt footer report. Loading only the
 * messages made a resumed session print `0 turns · 0 in · 0 out` next to a
 * 34-message transcript, which reads as a broken restore rather than a fresh
 * one.
 */
export const resumeSession = async (state: SessionState): Promise<boolean> => {
  if (!state.store) {
    return false;
  }
  state.messages = await state.store.load();
  state.taskLedger = await state.store.loadTaskLedger();
  state.name = await loadSessionName(state.store);
  const usage = await state.store.loadUsage();
  state.turns = usage.turns;
  state.totalUsage = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
  state.contextUsedTokens = usage.contextUsedTokens;
  state.contextUsageEstimated = usage.contextUsageEstimated;
  state.lastOutputTokens = usage.lastOutputTokens;
  state.cacheReadTokens = usage.cacheReadTokens ?? 0;
  state.cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  state.spendUsd = usage.spendUsd ?? 0;

  /**
   * Session-aware context priming: inject a short summary of recent work so the
   * resumed model knows what was happening without replaying the whole transcript.
   * Only for resumed sessions (--continue / --session), not new sessions.
   */
  if (state.messages.length > 10 && state.model) {
    try {
      const summary = await generateSessionSummary(state.model.model, state.messages);
      if (summary) {
        state.system = `${state.system}\n\n<session-summary>\nPrior work summary:\n${summary}\n</session-summary>`;
      }
    } catch {
      // Summary generation is best-effort; continue without it.
    }
  }

  // Restore reasoning trace from the previous session so the TUI sidebar and
  // continued turns can show the full trace history.
  state.reasoningTrace = await state.store?.loadReasoningTrace() ?? [];

  return state.messages.length > 0;
};

/**
 * Estimated token count for a string (4 chars ≈ 1 token).
 */
const estimateTokens = (value: string): number => Math.ceil(value.length / 4);

/**
 * Threshold (estimated tokens) above which auto-compaction is triggered.
 */
export const AUTO_COMPACT_THRESHOLD_TOKENS = 100_000;

/**
 * Plain-text extraction of a model message for analysis and summarization.
 */
const compactMessageText = (msg: ModelMessage): string => {
  const content = msg.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "tool-call") return `[tool call: ${part.toolName}]`;
      if (part.type === "tool-result") {
        const output = (part as unknown as Record<string, unknown>).output;
        return typeof output === "string" ? output.slice(0, 300) : String(output ?? "").slice(0, 300);
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
};

/**
 * True when a message carries a tool call or result for the given tool name.
 */
const messageHasTool = (msg: ModelMessage, toolName: string): boolean => {
  const content = msg.content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) => (part.type === "tool-call" || part.type === "tool-result") && part.toolName === toolName,
  );
};

/**
 * Patterns that indicate a user is correcting or redirecting the agent.
 */
const CORRECTION_PATTERNS = [
  /\bno[,!\s]/i,
  /\bwait\b/i,
  /\bactually\b/i,
  /\bi meant\b/i,
  /\bcorrection\b/i,
  /\bthat.?s? wrong\b/i,
  /\bstop\b/i,
  /\bundo\b/i,
  /\brevert\b/i,
  /\bnever mind\b/i,
  /\bscrap that\b/i,
];

const isUserCorrection = (msg: ModelMessage): boolean => {
  if (msg.role !== "user") return false;
  const text = compactMessageText(msg).toLowerCase();
  return CORRECTION_PATTERNS.some((p) => p.test(text));
};

/**
 * A "turn" is a user message plus all following assistant/tool messages
 * until the next user message. Turns are the unit of preservation/summarization.
 */
type CompactTurn = {
  index: number;
  messages: ModelMessage[];
  important: boolean;
  reason: string;
};

const groupIntoTurns = (messages: ModelMessage[]): CompactTurn[] => {
  const turns: CompactTurn[] = [];
  let current: ModelMessage[] = [];
  let startIndex = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      if (current.length > 0) {
        turns.push({ index: startIndex, messages: current, important: false, reason: "" });
      }
      current = [msg];
      startIndex = i;
    } else {
      current.push(msg);
    }
  }
  if (current.length > 0) {
    turns.push({ index: startIndex, messages: current, important: false, reason: "" });
  }
  return turns;
};

const countTurnTokens = (turn: CompactTurn): number =>
  turn.messages.reduce((sum, m) => sum + estimateTokens(compactMessageText(m)), 0);

const SMART_SUMMARIZE_INSTRUCTION = `Summarize this turn of a coding-agent transcript in 2-3 sentences.
Preserve exact file paths, command names, and key decisions. Be terse — facts only, no prose.`;

const summarizeTurn = async (model: LanguageModel, turn: CompactTurn): Promise<string> => {
  const transcript = turn.messages
    .map((m) => `<${m.role}>\n${compactMessageText(m).slice(0, 3000)}\n</${m.role}>`)
    .join("\n");
  const result = await generateText({
    model,
    system: SMART_SUMMARIZE_INSTRUCTION,
    prompt: transcript,
    maxOutputTokens: 500,
  });
  return result.text.trim();
};

/**
 * Generate a 2-3 sentence summary of the last 10 turns of a session,
 * for injecting into the system prompt when resuming a session.
 */
const SESSION_SUMMARY_INSTRUCTION = `Summarize this session's prior work in 2-3 sentences for a model continuing the task.
Preserve exact file paths, key decisions, and anything still unresolved. Be terse — facts only, no prose.`;

const generateSessionSummary = async (
  model: LanguageModel,
  messages: ModelMessage[],
): Promise<string | null> => {
  if (messages.length < 4) return null;

  const turns = groupIntoTurns(messages);
  const recentTurns = turns.slice(-10);
  if (recentTurns.length === 0) return null;

  const transcript = recentTurns
    .flatMap((t) => t.messages)
    .map((m) => `<${m.role}>\n${compactMessageText(m).slice(0, 3000)}\n</${m.role}>`)
    .join("\n");

  const result = await generateText({
    model,
    system: SESSION_SUMMARY_INSTRUCTION,
    prompt: transcript,
    maxOutputTokens: 500,
  });

  return result.text.trim() || null;
};

/**
 * Smart compaction: preserve turns with task_ledger activity, remember tool calls,
 * or user corrections; summarize everything else using the model.
 *
 * When `preview` is true, returns a description without modifying `messages`.
 * When `smart` is false, falls back to truncation (no model summarization).
 */
export const smartCompactSession = async (opts: {
  messages: ModelMessage[];
  model: LanguageModel;
  system: string;
  preview?: boolean;
  smart?: boolean;
}): Promise<{
  messages: ModelMessage[];
  droppedMessages: number;
  preservedMessages: number;
  summaryChars: number;
  preview: string;
} | null> => {
  const { messages, model, system, preview = false, smart = true } = opts;

  if (messages.length < 4) return null;

  const turns = groupIntoTurns(messages);

  // Mark important turns: task_ledger activity, remember calls, or user corrections.
  for (const turn of turns) {
    const hasTaskLedger = turn.messages.some((m) => messageHasTool(m, "task_ledger"));
    const hasRemember = turn.messages.some((m) => messageHasTool(m, "remember"));
    const hasCorrection = turn.messages.some(isUserCorrection);

    if (hasTaskLedger) {
      turn.important = true;
      turn.reason = "task_ledger activity";
    } else if (hasRemember) {
      turn.important = true;
      turn.reason = "remember tool call";
    } else if (hasCorrection) {
      turn.important = true;
      turn.reason = "user correction";
    }
  }

  const importantTurns = turns.filter((t) => t.important);
  const unimportantTurns = turns.filter((t) => !t.important);

  if (unimportantTurns.length === 0) return null;

  // Summarize unimportant turns.
  const summaries: string[] = [];
  if (smart) {
    for (const turn of unimportantTurns) {
      try {
        const summary = await summarizeTurn(model, turn);
        summaries.push(`[Turn ${turn.index}] ${summary}`);
      } catch {
        summaries.push(`[Turn ${turn.index}] (summarization failed)`);
      }
    }
  } else {
    for (const turn of unimportantTurns) {
      summaries.push(
        `[Turn ${turn.index}] ${turn.messages.map((m) => `[${m.role}] ${compactMessageText(m).slice(0, 160)}`).join(" | ")}`,
      );
    }
  }

  const summaryText = summaries.join("\n");
  const summaryChars = summaryText.length;

  const preservedCount = importantTurns.reduce((sum, t) => sum + t.messages.length, 0);
  const summarizedCount = unimportantTurns.reduce((sum, t) => sum + t.messages.length, 0);

  const previewLines = [
    "Smart compaction preview:",
    `  Total messages: ${messages.length}`,
    `  Preserved (important): ${preservedCount} messages across ${importantTurns.length} turns`,
    `  Summarized: ${summarizedCount} messages across ${unimportantTurns.length} turns`,
    `  Summary length: ~${summaryChars} chars`,
    "",
    "Important turns preserved:",
    ...importantTurns.map((t) => `  - Turn ${t.index}: ${t.reason} (${t.messages.length} messages)`),
    "",
    "Summary of unimportant turns:",
    summaryText.slice(0, 2000),
  ];

  if (preview) {
    return {
      messages,
      droppedMessages: 0,
      preservedMessages: preservedCount,
      summaryChars,
      preview: previewLines.join("\n"),
    };
  }

  // Build compacted transcript: task + summary + important turns + recent tail.
  const tailStart = Math.max(0, messages.length - 6);
  const tailIndices = new Set<number>();
  for (let i = tailStart; i < messages.length; i++) tailIndices.add(i);

  const compacted: ModelMessage[] = [];
  compacted.push(messages[0]!); // Keep first user message (original task).

  compacted.push({
    role: "user",
    content:
      `<compacted-history>\nThe transcript was smart-compacted.\n\n` +
      `Summary of earlier unimportant turns:\n\n${summaryText}\n\n` +
      `Preserved important turns (kept verbatim):\n` +
      importantTurns.map((t) => `Turn ${t.index}: ${t.reason}`).join("\n") +
      `\n</compacted-history>`,
  });

  // Add important turns verbatim (skip any already in the recent tail).
  for (const turn of importantTurns) {
    for (const m of turn.messages) {
      const idx = messages.indexOf(m);
      if (idx === -1 || tailIndices.has(idx)) continue;
      compacted.push(m);
    }
  }

  // Add recent tail verbatim.
  for (let i = tailStart; i < messages.length; i++) {
    compacted.push(messages[i]!);
  }

  return {
    messages: compacted,
    droppedMessages: messages.length - compacted.length,
    preservedMessages: preservedCount,
    summaryChars,
    preview: previewLines.join("\n"),
  };
};
