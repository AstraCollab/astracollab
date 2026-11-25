import type {
  ArbiterEvaluationResult,
  MemoryInclusionReason,
  MemoryInjectionEntry,
  MemoryInjectionReport,
  MemoryReconciliation,
  ArbiterFn,
  CognitiveMemoryOptions,
  CognitiveMemoryStateSnapshot,
  KnowledgeTension,
  MemoryItem,
  MemoryTier,
  ProprioceptiveSelfModel,
  TrajectoryPrediction,
} from "./types.js";
import { runFastGate } from "./fast-gate.js";
import {
  CANDIDATE_FLOOR,
  COLLAPSE_THRESHOLD,
  estimateTokens,
  gistOf,
  distinctiveTokens,
  isInteractionScoped,
  isLossyRewrite,
  MAX_CANDIDATES,
  overlapScore,
  PROMOTE_THRESHOLD,
  relevanceTokens,
  similarity,
  DEFAULT_LEXICAL_WEIGHT,
  DEFAULT_SEMANTIC_WEIGHT,
} from "./relevance.js";
import type { HybridScoreResult } from "./types.js";
import type { EmbeddingProvider } from "./embeddings.js";
import { compactL3, shouldAutoCompact, type CompactionOptions, type CompactionResult } from "./compaction.js";

/**
 * CognitiveMemory
 *
 * An intelligent 4-tier cache layer (L0-L3) with:
 * - Anticipatory pre-staging (predicts next turn's needs)
 * - Tension tracking (pinned contradictions in L0)
 * - Proprioceptive self-model (guards weak domains)
 * - Zero added TTFT latency (runs asynchronously post-turn)
 */
/**
 * Relevance scoring, shared by automatic promotion and on-demand `search()`.
 *
 * It used to be a single domain string compared with `turn.includes(domain)`,
 * which almost never matched: a memory tagged "naming-conventions" cannot match
 * a question that says "naming". Overlap over content words works because the
 * memory text and the question share the words that identify the fact.
 */
/*
 * Relevance scoring, merge safety and index formatting all live in
 * `./relevance.ts` rather than here.
 *
 * They used to be private copies in this file, and the same logic was separately
 * reimplemented in the service. Three copies of a merge rule is three chances to
 * disagree about whether a fact was lost, so there is now exactly one, and it is
 * the version with the hostname and containment fixes in it.
 */

/** L1 only starts evicting past this size. */
const DEMOTE_ABOVE = 5


export class CognitiveMemory {
  // L0: Pinned core state (identity, self-model, active tensions)
  private activeTensions: Map<string, KnowledgeTension> = new Map();
  private selfModel: ProprioceptiveSelfModel;
  private activeTaskTrace = "";

  // L1: Hot Cache (pre-staged for upcoming turn)
  private l1HotCache: Map<string, MemoryItem> = new Map();

  // L2: Warm Storage (indexed candidates ready for promotion)
  private l2WarmStore: Map<string, MemoryItem> = new Map();

  // L3: Cold Archive (historical, loaded on demand)
  private l3ColdArchive: Map<string, MemoryItem> = new Map();

  // Episodic Memory: Debugging sessions with steps (tried X, failed, tried Y, succeeded)
  private episodicStore: Map<string, import("./types.js").EpisodicMemory> = new Map();

  /** Project this cognitive memory instance operates within. */
  private projectId: string;
  /** Agent identity this cognitive memory instance represents. */
  private agentId: string;
  /** Type of agent (e.g., "coding", "research", "support"). Optional. */
  private agentType?: string;

  private maxL0Tokens: number;
  private maxL1Tokens: number;
  private maxL2Tokens: number;
  private maxL3Tokens: number;
  /** Ceiling on everything injected into one prompt, index and bodies together. */
  private maxTotalTokens: number;
  private arbiter: ArbiterFn | null = null;
  private autoExtractMemories: boolean;
  /** Model-backed turn extractor; the regex fallback runs when this is absent. */
  private reconcile?: CognitiveMemoryOptions["reconcile"];
  private extract?: (turn: { userMessage: string; assistantResponse: string }) => Promise<{
    memories: Array<{ content: string; domains?: string[] }>;
    tensions?: Array<{
      claimA: string;
      claimB: string;
      impact: "low" | "medium" | "critical";
      actionableQuestion: string;
    }>;
  }>;
  private onPersist?: (state: CognitiveMemoryStateSnapshot) => Promise<void> | void;

  // Embedding support for semantic recall
  private embeddingProvider: EmbeddingProvider | null = null;
  private lexicalWeight: number;
  private semanticWeight: number;

  // Compaction support
  private compactionModel: import("ai").LanguageModel | null = null;
  private compactionMinClusterSize: number;
  private compactionAutoThreshold: number;
  private compactionAutoInterval: number;

  private stats = {
    totalTurnsProcessed: 0,
    predictionsHit: 0,
    predictionsTotal: 0,
    tensionsDetected: 0,
  };

  // Trajectory prediction context
  private recentToolCalls: Array<{ name: string; input?: Record<string, unknown> }> = [];
  private recentFilePaths: string[] = [];
  private gitUncommittedFiles: string[] = [];

  constructor(options?: CognitiveMemoryOptions) {
    this.projectId = options?.projectId ?? '';
    this.agentId = options?.agentId ?? '';
    this.agentType = options?.agentType;

    this.maxL0Tokens = options?.maxL0Tokens ?? 2000;
    this.maxTotalTokens = options?.maxTotalTokens ?? 2000;
    // L1 hot cache budget should not exceed what can actually be injected into the prompt.
    // Default to maxTotalTokens so L1 never grows larger than the injection ceiling.
    this.maxL1Tokens = options?.maxL1Tokens ?? this.maxTotalTokens;
    this.maxL2Tokens = options?.maxL2Tokens ?? 20000;
    this.maxL3Tokens = options?.maxL3Tokens ?? 50000;
    this.arbiter = options?.arbiter ?? null;
    this.autoExtractMemories = options?.autoExtractMemories ?? true;
    this.extract = options?.extract;
    this.reconcile = options?.reconcile;
    this.onPersist = options?.onPersist;
    this.embeddingProvider = options?.embeddingProvider ?? null;
    this.lexicalWeight = options?.lexicalWeight ?? DEFAULT_LEXICAL_WEIGHT;
    this.semanticWeight = options?.semanticWeight ?? DEFAULT_SEMANTIC_WEIGHT;

    // Compaction options
    this.compactionModel = options?.compaction?.model ?? null;
    this.compactionMinClusterSize = options?.compaction?.minClusterSize ?? 20;
    this.compactionAutoThreshold = options?.compaction?.autoCompactThreshold ?? 500;
    this.compactionAutoInterval = options?.compaction?.autoCompactInterval ?? 50;

    this.selfModel = {
      domains: options?.initialSelfModel?.domains ?? {},
      calibrationFactor: options?.initialSelfModel?.calibrationFactor ?? 1.0,
      activeDomains: options?.initialSelfModel?.activeDomains ?? [],
    };
  }

  /**
   * Sub-1ms synchronous call to produce the prompt context block.
   * Concatenates L0 (active tensions + self-model) and pre-staged L1.
   * Adds zero latency to TTFT.
   */
  /**
   * Decide what goes into this turn's prompt, and record why.
   *
   * Follows the index/body split that Claude Code's `MEMORY.md` and Letta's
   * progressive disclosure both converged on: a short index of every memory is
   * always present, and a body is only spent where a deterministic signal earned
   * it. Always injecting bodies costs an order of magnitude more tokens and, per
   * Chroma's context-rot work, injects distractors by construction.
   *
   * @param forceFull memory ids whose body should be included regardless of tier.
   * @param indexOnly if true, only include index entries (gist) without bodies.
   */
  planInjection(options: { 
    userMessage?: string; 
    forceFull?: Iterable<string>; 
    indexOnly?: boolean 
  } = {}): MemoryInjectionReport {
    const force = new Set(options.forceFull ?? []);
    const indexOnly = options.indexOnly ?? false;
    const sections: string[] = [];
    const entries: MemoryInjectionEntry[] = [];
    let used = 0;
    let truncated = false;

    const include = (
      item: MemoryItem,
      reason: MemoryInclusionReason,
      withBody: boolean
    ): void => {
      const gist = gistOf(item);
      // When indexOnly is true, never include body regardless of withBody
      const body = indexOnly || !withBody ? undefined : item.content;
      const tags = item.metadata.domains.slice(0, 3);
      const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
      const tokens = estimateTokens(`${gist}${suffix}${body ?? ""}`);
      if (used + tokens > this.maxTotalTokens) {
        truncated = true;
        return;
      }
      used += tokens;
      entries.push({ id: item.id, tier: item.tier, reason, gist, body, tokens, projectId: this.projectId, agentId: this.agentId, agentType: this.agentType });
    };

    // Fast gate: catch a contradiction in what the user just said.
    if (options.userMessage) {
      const gate = runFastGate(options.userMessage, this.recentFilePaths);
      if (gate.action === "inject_caution" && gate.cautionNote) {
        sections.push(`### ⚠️ Correction Detected In This Message\n${gate.cautionNote}`);
      } else if (gate.action === "auto_resolve" && gate.matchedClaim && gate.matchedFile) {
        // Auto-resolve tensions matching the verified claim
        const resolved = this.resolveMatchingTensions(gate.matchedClaim, gate.matchedFile);
        if (resolved > 0) {
          sections.push(
            `### ✅ Auto-Resolved Contradiction\n` +
            `User's correction "${gate.matchedClaim}" verified in ${gate.matchedFile}` +
            (gate.matchedLine ? `:${gate.matchedLine}` : "") +
            `. ${resolved} tension(s) resolved.`
          );
        }
      }
    }

    // Weak-domain warnings: domains this agent is unreliable in.
    const weakDomains = this.selfModel.activeDomains
      .map((d) => ({ d, capability: this.selfModel.domains[d] }))
      .filter((x) => x.capability && x.capability.reliabilityScore < 0.75);
    if (weakDomains.length > 0) {
      const lines = weakDomains.map(({ d, capability }) => {
        const cap = capability!;
        include(
          {
            id: `guardrail-${d}`,
            content: `${d}: reliability ${Math.round(cap.reliabilityScore * 100)}% over ${cap.sampleCount} tasks.${
              cap.knownFailurePatterns.length > 0 ? ` Known pitfalls: ${cap.knownFailurePatterns.join("; ")}` : ""
            }${cap.recommendedStrategies.length > 0 ? ` Approach: ${cap.recommendedStrategies.join("; ")}` : ""}`,
            bookmark: `${d} weak domain`,
            tier: "L0",
            metadata: { domains: [d], createdAt: Date.now(), lastAccessedAt: Date.now(), accessCount: 0, projectId: this.projectId, agentId: this.agentId, agentType: this.agentType },
            projectId: this.projectId,
            agentId: this.agentId,
            agentType: this.agentType,
          },
          "guardrail",
          true,
        );
        return `- ${d} (${Math.round(cap.reliabilityScore * 100)}% reliable): ${
          cap.knownFailurePatterns.join("; ") || "be careful"
        }`;
      });
      sections.push(`### Weak Domains — Under 75% Reliability\n${lines.join("\n")}`);
    }

    // Index: one line per memory, bodies withheld unless a trigger earned them.
    const indexLines: string[] = [];
    for (const item of this.l1HotCache.values()) {
      const tags = item.metadata.domains.slice(0, 3);
      const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
      if (force.has(item.id)) {
        include(item, "trigger", true);
        indexLines.push(`- ${item.content}${suffix}`);
      } else {
        include(item, "index", false);
        indexLines.push(`- ${gistOf(item)}${suffix}`);
      }
    }
    if (indexLines.length > 0) {
      sections.push(
        [
          "### Memory index — established earlier in this project",
          "One line per remembered item. Use `recall` to pull a full item, then treat it as true.",
          ...indexLines,
        ].join("\n"),
      );
    }

    // Unresolved contradictions earn full bodies: they are prompts to clarify, not trivia.
    const activeTensions = [...this.activeTensions.values()].filter((t) => t.status === "active");
    if (activeTensions.length > 0) {
      const lines = activeTensions.map((t) => {
        include(
          {
            id: t.id,
            content: `${t.claimA.statement} vs ${t.claimB.statement} — ${t.actionableQuestion}`,
            bookmark: t.claimA.statement,
            tier: "L0",
            metadata: { domains: [], createdAt: t.claimA.timestamp, lastAccessedAt: Date.now(), accessCount: 0, projectId: this.projectId, agentId: this.agentId, agentType: this.agentType },
            projectId: this.projectId,
            agentId: this.agentId,
            agentType: this.agentType,
          },
          "tension",
          true,
        );
        return `- [${t.impact.toUpperCase()}] "${t.claimA.statement}" conflicts with "${t.claimB.statement}". Ask: ${t.actionableQuestion}`;
      });
      sections.push(`### Unresolved Contradictions\n${lines.join("\n")}`);
    }

    return {
      text: sections.length > 0 ? `\n## Cognitive Memory State\n${sections.join("\n\n")}\n` : "",
      entries,
      totalTokens: used,
      truncated,
    };
  }

  /** Prompt text only. Prefer `planInjection` when you want to log what went in. */
  getPromptContext(currentUserMessage?: string): string {
    return this.planInjection({ userMessage: currentUserMessage }).text;
  }

  /**
   * Search every tier for memories relevant to `query`.
   *
   * This is the on-demand path, exposed to the agent as a tool. Pre-staging into
   * the prompt is a best-effort optimisation; a model that does not read the
   * block, or whose question shares no words with it, can still ask. Ranking is
   * deterministic — no model involved — so recall does not depend on model
   * quality.
   */
  search(query: string, limit = 8): Array<{ item: MemoryItem; score: number }> {
    const q = relevanceTokens(query);
    if (q.size === 0) return [];

    const pool: MemoryItem[] = [
      ...this.l1HotCache.values(),
      ...this.l2WarmStore.values(),
      ...this.l3ColdArchive.values(),
    ];

    // Lexical-only scoring (synchronous for backward compatibility)
    const scored = pool
      .map((item) => ({
        item,
        score: overlapScore(q, relevanceTokens(`${item.content} ${item.metadata.domains.join(" ")}`)),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.item.content.length - b.item.content.length);

    // Collapse paraphrases of the same fact to the best-scoring instance.
    const seen: string[] = [];
    const out: Array<{ item: MemoryItem; score: number }> = [];
    for (const entry of scored) {
      if (seen.some((existing) => similarity(existing, entry.item.content) >= COLLAPSE_THRESHOLD)) {
        continue;
      }
      seen.push(entry.item.content);
      out.push(entry);
      if (out.length >= Math.max(1, limit)) break;
    }
    return out;
  }

  /**
   * Post-turn asynchronous execution.
   * Fired when the agent finishes streaming its response to the user.
   * Evaluates turn, manages L1 cache, detects tensions, updates self-model.
   */
  async postTurnAsync(params: {
    userMessage: string;
    assistantResponse: string;
    detectedDomains?: string[];
    recentToolCalls?: Array<{ name: string; input?: Record<string, unknown> }>;
    recentFilePaths?: string[];
    gitUncommittedFiles?: string[];
  }): Promise<void> {
    this.stats.totalTurnsProcessed += 1;

    // Update trajectory prediction context
    if (params.recentToolCalls) {
      this.recentToolCalls = params.recentToolCalls.slice(-10); // Keep last 10
    }
    if (params.recentFilePaths) {
      this.recentFilePaths = params.recentFilePaths.slice(-20); // Keep last 20
    }
    if (params.gitUncommittedFiles) {
      this.gitUncommittedFiles = params.gitUncommittedFiles;
    }

    // 1. Update active domains
    if (params.detectedDomains && params.detectedDomains.length > 0) {
      this.selfModel.activeDomains = Array.from(
        new Set([...this.selfModel.activeDomains, ...params.detectedDomains])
      );
    }

    // 2. Select candidates from L2 for Arbiter evaluation
    const candidates = Array.from(this.l2WarmStore.values())
      .slice(0, 20)
      .map((item) => ({
        id: item.id,
        bookmark: item.bookmark,
        domains: item.metadata.domains,
        hasTension: false,
      }));

    const l1Summaries = Array.from(this.l1HotCache.values()).map((m) => ({
      id: m.id,
      bookmark: m.bookmark,
      domains: m.metadata.domains,
    }));

    // 3. Run Arbiter if configured, or use built-in heuristic arbiter
    const evaluation = this.arbiter
      ? await this.arbiter({
          turnText: params.userMessage,
          assistantReply: params.assistantResponse,
          l0Prompt: this.activeTaskTrace,
          l1Summaries,
          candidates,
          projectId: this.projectId,
          agentId: this.agentId,
          agentType: this.agentType,
          recentToolCalls: this.recentToolCalls,
          recentFilePaths: this.recentFilePaths,
          gitUncommittedFiles: this.gitUncommittedFiles,
        })
      : this.runHeuristicArbiter(params, candidates);

    // 4. Apply Arbiter Decision
    this.applyArbiterDecision(evaluation);

    // 5. Learn from the turn. A model-backed extractor is preferred: the regex
    //    fallback only catches "always/never/remember to", so plain project
    //    facts ("the staging URL is X") were never learned at all.
    if (this.autoExtractMemories) {
      if (this.extract) {
        try {
          await this.applyExtraction(
            await this.extract({ userMessage: params.userMessage, assistantResponse: params.assistantResponse }),
          );
        } catch {
          // A failed extraction must not break the turn; the regex fallback below
          // still gets a chance.
          await this.autoExtractTurnMemory(params.userMessage, params.assistantResponse);
        }
      } else if (params.assistantResponse.length > 50) {
        await this.autoExtractTurnMemory(params.userMessage, params.assistantResponse);
      }
    }

    // 6. Enforce the L0/L1 budgets so the "cache" cannot grow without bound.
    this.enforceBudgets();

    // 7. Auto-compact L3 if needed
    if (this.compactionModel && shouldAutoCompact(this.l3ColdArchive.size, this.stats.totalTurnsProcessed, {
      model: this.compactionModel,
      minClusterSize: this.compactionMinClusterSize,
      autoCompactThreshold: this.compactionAutoThreshold,
      autoCompactInterval: this.compactionAutoInterval,
    })) {
      try {
        const result = await compactL3(Array.from(this.l3ColdArchive.values()), {
          model: this.compactionModel,
          minClusterSize: this.compactionMinClusterSize,
          autoCompactThreshold: this.compactionAutoThreshold,
          autoCompactInterval: this.compactionAutoInterval,
        });

        // Apply compaction results: archive old memories, add summaries to L2
        for (const cluster of result.clusters) {
          // Remove archived memories from L3
          for (const id of cluster.memoryIds) {
            this.l3ColdArchive.delete(id);
          }

          // Add convention summary to L2
          if (cluster.convention && cluster.summary) {
            const now = Date.now();
            const id = `conv-${now}-${Math.random().toString(36).slice(2, 7)}`;
            this.l2WarmStore.set(id, {
              id,
              content: `Project convention (${cluster.domain}): ${cluster.summary}`,
              bookmark: `Convention: ${cluster.summary.slice(0, 80)}`,
              tier: "L2",
              metadata: {
                domains: [cluster.domain, "convention"],
                createdAt: now,
                lastAccessedAt: now,
                accessCount: 0,
                projectId: this.projectId,
                agentId: this.agentId,
                agentType: this.agentType,
                isGuardrail: true,
              },
              projectId: this.projectId,
              agentId: this.agentId,
              agentType: this.agentType,
            });
          }
        }

        if (process.env.NAH_MEMORY_DEBUG) {
          console.log(`  [compaction] summarized=${result.summarized} conventions=${result.conventionsCreated} L3 size=${this.l3ColdArchive.size}`);
        }
      } catch (error) {
        if (process.env.NAH_MEMORY_DEBUG) {
          console.log(`  [compaction] failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    // Auto-compact L3 when it grows beyond 500 items, every 50 turns
    if (this.l3ColdArchive.size > 500 && this.stats.totalTurnsProcessed % 50 === 0) {
      await this.compactL3();
    }

    // 8. Trigger persistence callback if registered
    if (this.onPersist) {
      try {
        await this.onPersist(this.getSnapshot());
      } catch {
        // Non-blocking
      }
    }
  }

  /**
   * Fold extracted memories and tensions in, skipping anything already known.
   *
   * Extracted items land in L2 rather than L1: they are candidates, and the
   * arbiter decides what is worth pre-staging. That is what gives the tiering
   * something to actually do — previously nothing ever wrote to L2, so every
   * arbiter run evaluated an empty candidate set.
   */
  private async applyExtraction(result: {
    memories: Array<{ content: string; domains?: string[] }>;
    tensions?: Array<{
      claimA: string;
      claimB: string;
      impact: "low" | "medium" | "critical";
      actionableQuestion: string;
    }>;
  }): Promise<void> {
    // Memories held aside for one batched adjudication at the end of the turn.
    const pending: Array<{ content: string; candidates: MemoryItem[] }> = [];
    for (const memory of result.memories ?? []) {
      const content = memory.content.trim();
      if (content.length < 8 || content.length > 600) continue;
      if (isInteractionScoped(content)) continue;

      // Two stages: recall candidates cheaply, then adjudicate.
      //
      // The safe default when nothing can adjudicate, or when the adjudicator is
      // unsure, is to add. An unmerged duplicate costs one row; a wrong merge
      // corrupts what we believe and is hard to unwind. Zep publishes the same
      // bias: prefer under-merge over over-merge.
      let stored = content;
      const candidates = this.recallSimilar(content);
      if (candidates.length > 0) {
        let verdict: MemoryReconciliation = { action: "add" };
        if (this.reconcile) {
          // Deferred: one adjudicator call for the whole turn, not one per
          // memory. Awaiting inside this loop made a five-memory turn cost six
          // serial model calls.
          // Added optimistically below, then the batch verdict may reject,
          // merge or replace it. Storing first keeps memory available even if
          // the adjudicator is slow or never answers.
          pending.push({ content, candidates });
        } else if (candidates.some((c) => c.content.trim().toLowerCase() === content.trim().toLowerCase())) {
          // Byte-identical restatement: never worth storing twice.
          verdict = { action: "merge" };
        }

        if (verdict.action === "reject") continue;
        if (verdict.action === "merge") {
          // Merge means one memory survives, holding the fuller statement -
          // never "keep both" and never "keep the barer one". A rewrite that
          // would drop information is declined, and falling through stores the
          // restatement separately instead of losing what it added.
          // The incoming statement was never stored, so there is nothing to
          // remove: it folds into the survivor or falls through and is kept.
          if (candidates[0] && this.mergeInto(candidates[0], verdict.content, { text: content, stored: false })) {
            continue;
          }
        }
        if (verdict.action === "replace") {
          // Supersede rather than keep both: the old entry stops being returned.
          this.supersede(candidates.map((c) => c.content));
        }
        stored = verdict.content?.trim() || content;
      }

      const now = Date.now();
      const id = `mem-${now}-${Math.random().toString(36).slice(2, 7)}`;
      // File it in L1, not L2. The user stated this one turn ago, so it is
      // relevant by definition: waiting for the arbiter to promote it added a
      // one-turn lag, which meant a freshly-taught fact was still missing from
      // the very next prompt.
      await this.addMemory(
        {
          id,
          content: stored,
          bookmark: stored.slice(0, 80),
          tier: "L1",
          metadata: {
            domains: memory.domains ?? [],
            createdAt: now,
            lastAccessedAt: now,
            accessCount: 1,
            projectId: this.projectId,
            agentId: this.agentId,
            agentType: this.agentType,
          },
          projectId: this.projectId,
          agentId: this.agentId,
          agentType: this.agentType,
        },
        "L1",
      );
    }

    // One adjudicator call for the whole turn. Failures fall back to "keep
    // both", so a flaky model costs duplicates, never lost information.
    if (pending.length > 0 && this.reconcile) {
      let verdicts: MemoryReconciliation[] = [];
      try {
        verdicts = await this.reconcile({
          items: pending.map((p) => ({ candidate: p.content, remember: p.candidates.map((c) => c.content) })),
        });
      } catch {
        verdicts = [];
      }
      for (const [index, entry] of pending.entries()) {
        const verdict = verdicts[index];
        if (!verdict) continue;
        if (verdict.action === "reject") this.removeByContent(entry.content);
        else if (verdict.action === "merge") {
          const survivor = entry.candidates[0];
          // Stored optimistically, so the duplicate is removed on the way in -
          // before the rewrite, never after.
          if (survivor && this.mergeInto(survivor, verdict.content, { text: entry.content, stored: true })) {
            continue;
          }
        } else if (verdict.action === "replace") {
          this.supersede(entry.candidates.map((c) => c.content));
          if (verdict.content) this.replaceByContent(entry.content, verdict.content);
        }
      }
    }

    for (const tension of result.tensions ?? []) {
      const key = `${tension.claimA}::${tension.claimB}`.toLowerCase();
      if (this.activeTensions.has(key)) continue;
      this.addTension({
        id: key,
        status: "active",
        claimA: { source: "user", statement: tension.claimA, timestamp: Date.now() },
        claimB: { source: "conversation", statement: tension.claimB, timestamp: Date.now() },
        impact: tension.impact,
        taskRelevance: 1,
        actionableQuestion: tension.actionableQuestion,
        projectId: this.projectId,
        agentId: this.agentId,
        agentType: this.agentType,
      });
    }
  }

  /** Drop an entry by its exact content. */
  private removeByContent(content: string): void {
    const target = content.trim().toLowerCase();
    for (const map of [this.l1HotCache, this.l2WarmStore, this.l3ColdArchive]) {
      for (const [id, item] of map) {
        if (item.content.trim().toLowerCase() === target) map.delete(id);
      }
    }
  }

  /** Rewrite one entry's text in place, matched on its old value. */
  private replaceByContent(from: string, to: string): void {
    const target = from.trim().toLowerCase();
    for (const map of [this.l1HotCache, this.l2WarmStore, this.l3ColdArchive]) {
      for (const item of map.values()) {
        if (item.content.trim().toLowerCase() === target && !isLossyRewrite(item.content, to)) {
          this.enrich(item, to);
        }
      }
    }
  }

  /** Replace an entry's content, keeping its identity and tags. */
  private enrich(target: MemoryItem, content: string): void {
    target.content = content;
    target.bookmark = content.slice(0, 80);
    target.metadata.lastAccessedAt = Date.now();
  }

  /**
   * Fold a duplicate into its survivor, refusing rewrites that drop anything.
   *
   * `merge` returns the model's idea of the fuller statement, and overwriting
   * with it deletes whatever the model happened to leave out. The under-merge
   * bias covers merging the *wrong* pair, but nothing covered a lossy rewrite
   * of the right pair, so containment is checked first.
   *
   * @returns false when the rewrite would lose information, in which case the
   * caller keeps both entries.
   */
  private mergeInto(
    survivor: MemoryItem,
    replacement: string | undefined,
    duplicate: { text: string; stored: boolean },
  ): boolean {
    const text = replacement?.trim();
    // Both statements are checked, not just the survivor: a merge has to carry
    // everything either one held, so dropping the *incoming* qualifier loses it
    // just as permanently as dropping the survivor's.
    if (
      text &&
      (isLossyRewrite(survivor.content, text) || isLossyRewrite(duplicate.text, text))
    ) {
      return false;
    }
    // Remove the duplicate BEFORE rewriting the survivor: afterwards the two
    // hold the same text, so removing by content would match both.
    if (duplicate.stored) this.removeByContent(duplicate.text);
    if (text) this.enrich(survivor, text);
    return true;
  }

  /** Retire the entries a replacement supersedes, keeping them out of retrieval. */
  private supersede(contents: string[]): void {
    const targets = new Set(contents.map((c) => c.trim().toLowerCase()));
    for (const map of [this.l1HotCache, this.l2WarmStore, this.l3ColdArchive]) {
      for (const [id, item] of map) {
        if (targets.has(item.content.trim().toLowerCase())) map.delete(id);
      }
    }
  }

  /**
   * Existing memories worth adjudicating a candidate against.
   *
   * Cheap and deliberately over-inclusive. An identical string short-circuits
   * because it is never worth a model call; anything else above the recall floor
   * is offered to the adjudicator, which decides.
   */
  private recallSimilar(content: string): MemoryItem[] {
    const needle = distinctiveTokens(content);
    if (needle.size === 0) return [];
    const existing = [
      ...this.l1HotCache.values(),
      ...this.l2WarmStore.values(),
      ...this.l3ColdArchive.values(),
    ];

    const scored = existing
      .map((item) => {
        const have = distinctiveTokens(item.content);
        let shared = 0;
        for (const word of needle) if (have.has(word)) shared += 1;
        return { item, exact: item.content.trim().toLowerCase() === content.trim().toLowerCase(), score: have.size ? shared / Math.min(needle.size, have.size) : 0 };
      })
      // An exact restatement is certain; the rest are merely candidates.
      .filter((entry) => entry.exact || entry.score >= CANDIDATE_FLOOR)
      .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score);

    return scored.slice(0, MAX_CANDIDATES).map((entry) => entry.item);
  }

  /**
   * Keep the pinned tiers within budget.
   *
   * `maxL0Tokens`/`maxL1Tokens` were stored but never read, so L1 grew for the
   * lifetime of the process. Evict least-recently-accessed first, and demote to
   * L2 rather than dropping, so nothing is lost. L2 demotes to L3; L3 drops.
   */
  private enforceBudgets(): void {
    const trim = (map: Map<string, MemoryItem>, budget: number, demoteTo?: Map<string, MemoryItem>): void => {
      if (budget <= 0) return;
      let total = 0;
      for (const item of map.values()) total += item.content.length / 4;
      if (total <= budget) return;
      const ordered = [...map.values()].sort(
        (a, b) => a.metadata.lastAccessedAt - b.metadata.lastAccessedAt,
      );
      for (const item of ordered) {
        if (total <= budget) break;
        map.delete(item.id);
        total -= item.content.length / 4;
        // Demote rather than discard: it can be promoted again later.
        if (demoteTo) {
          demoteTo.set(item.id, { ...item, tier: demoteTo === this.l2WarmStore ? "L2" : "L3" });
        }
      }
    };
    trim(this.l1HotCache, this.maxL1Tokens, this.l2WarmStore);
    trim(this.l2WarmStore, this.maxL2Tokens, this.l3ColdArchive);
    trim(this.l3ColdArchive, this.maxL3Tokens);
  }

  /**
   * Manually trigger L3 compaction/summarization.
   * Clusters L3 memories by domain, summarizes large clusters, and stores conventions in L2.
   * Requires compaction model to be configured.
   */
  async compactL3(): Promise<CompactionResult | null> {
    if (!this.compactionModel) {
      if (process.env.NAH_MEMORY_DEBUG) {
        console.log("  [compaction] skipped: no compaction model configured");
      }
      return null;
    }

    if (this.l3ColdArchive.size === 0) {
      if (process.env.NAH_MEMORY_DEBUG) {
        console.log("  [compaction] skipped: L3 is empty");
      }
      return { summarized: 0, archived: 0, conventionsCreated: 0, clusters: [] };
    }

    try {
      const result = await compactL3(Array.from(this.l3ColdArchive.values()), {
        model: this.compactionModel,
        minClusterSize: this.compactionMinClusterSize,
        autoCompactThreshold: this.compactionAutoThreshold,
        autoCompactInterval: this.compactionAutoInterval,
      });

      // Apply compaction results: archive old memories, add summaries to L2
      for (const cluster of result.clusters) {
        // Remove archived memories from L3
        for (const id of cluster.memoryIds) {
          this.l3ColdArchive.delete(id);
        }

        // Add convention summary to L2
        if (cluster.convention && cluster.summary) {
          const now = Date.now();
          const id = `conv-${now}-${Math.random().toString(36).slice(2, 7)}`;
          this.l2WarmStore.set(id, {
            id,
            content: `Project convention (${cluster.domain}): ${cluster.summary}`,
            bookmark: `Convention: ${cluster.summary.slice(0, 80)}`,
            tier: "L2",
            metadata: {
              domains: [cluster.domain, "convention"],
              createdAt: now,
              lastAccessedAt: now,
              accessCount: 0,
              projectId: this.projectId,
              agentId: this.agentId,
              agentType: this.agentType,
              isGuardrail: true,
            },
            projectId: this.projectId,
            agentId: this.agentId,
            agentType: this.agentType,
          });
        }
      }

      if (process.env.NAH_MEMORY_DEBUG) {
        console.log(`  [compaction] summarized=${result.summarized} conventions=${result.conventionsCreated} L3 size=${this.l3ColdArchive.size}`);
      }

      return result;
    } catch (error) {
      if (process.env.NAH_MEMORY_DEBUG) {
        console.log(`  [compaction] failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    }
  }

  /**
   * Add a known tension manually or from an external source.
   */
  addTension(tension: KnowledgeTension): void {
    this.activeTensions.set(tension.id, tension);
    this.stats.tensionsDetected += 1;
  }

  /**
   * Mark a tension resolved with an optional reusable pattern.
   */
  resolveTension(id: string, resolution: { resolvedBy: string; pattern: string }): boolean {
    const t = this.activeTensions.get(id);
    if (!t) return false;
    t.status = "resolved";
    t.resolution = {
      resolvedAt: Date.now(),
      resolvedBy: resolution.resolvedBy,
      pattern: resolution.pattern,
    };
    return true;
  }

  /**
   * Auto-resolve tensions that match a claim verified in a recently accessed file.
   * Returns the number of tensions resolved.
   */
  resolveMatchingTensions(claim: string, filePath: string): number {
    const claimLower = claim.toLowerCase();
    let resolved = 0;

    for (const [id, tension] of this.activeTensions) {
      if (tension.status !== "active") continue;

      // Check if either claim matches the verified claim and references the file
      const claimA = tension.claimA.statement.toLowerCase();
      const claimB = tension.claimB.statement.toLowerCase();

      const claimAMatches = claimA.includes(claimLower) || claimLower.includes(claimA);
      const claimBMatches = claimB.includes(claimLower) || claimLower.includes(claimB);

      if ((claimAMatches || claimBMatches) && 
          (claimA.includes(filePath.toLowerCase()) || claimB.includes(filePath.toLowerCase()))) {
        // This tension is about the claim and references the file - auto-resolve
        tension.status = "resolved";
        tension.resolution = {
          resolvedAt: Date.now(),
          resolvedBy: "auto-resolve",
          pattern: `verified in code at ${filePath}`,
        };
        resolved++;
      }
    }

    return resolved;
  }

  /**
   * Add a memory directly to L2 warm storage or promote to L1.
   * Generates embedding if embedding provider is configured.
   */
  async addMemory(item: MemoryItem, targetTier: MemoryTier = "L2"): Promise<void> {
    // Generate embedding if provider is available and item doesn't have one
    if (this.embeddingProvider && (!item.embedding || item.embedding.length === 0)) {
      try {
        item.embedding = await this.embeddingProvider.embed(item.content);
      } catch {
        // Ignore embedding errors, continue without embedding
      }
    }

    item.tier = targetTier;
    if (targetTier === "L1") {
      this.l1HotCache.set(item.id, item);
    } else if (targetTier === "L2") {
      this.l2WarmStore.set(item.id, item);
    } else if (targetTier === "L3") {
      this.l3ColdArchive.set(item.id, item);
    }
  }

  /**
   * Drop one memory by id, from whichever tier holds it.
   *
   * The counterpart to `addMemory`, and the only way to retire a fact that has
   * turned out to be wrong. One map is not enough to look in: a promotion or a
   * demotion moves an id between them, so an id that is absent from the hot
   * cache may still be in the warm store or the archive. Short-circuiting on the
   * first hit is therefore safe — an id lives in exactly one of the three.
   */
  removeMemory(id: string): boolean {
    return this.l1HotCache.delete(id) || this.l2WarmStore.delete(id) || this.l3ColdArchive.delete(id);
  }

  // ========== Episodic Memory Methods ==========

  /**
   * Record a debugging session (episodic memory).
   */
  async addEpisodicMemory(episode: import("./types.js").EpisodicMemory): Promise<void> {
    this.episodicStore.set(episode.id, episode);
  }

  /**
   * Get a specific episodic memory by ID.
   */
  getEpisodicMemory(id: string): import("./types.js").EpisodicMemory | undefined {
    return this.episodicStore.get(id);
  }

  /**
   * Search episodic memories by query.
   * Matches against problem, steps, resolution, and tags.
   */
  searchEpisodic(query: string, limit = 10): Array<{ episode: import("./types.js").EpisodicMemory; score: number }> {
    const q = relevanceTokens(query);
    if (q.size === 0) return [];

    const scored = Array.from(this.episodicStore.values())
      .map((episode) => {
        const haystack = [
          episode.problem,
          episode.title,
          episode.tags.join(" "),
          episode.steps.map(s => s.action).join(" "),
          episode.resolution?.summary || "",
          episode.resolution?.rootCause || "",
          episode.resolution?.fix || "",
        ].join(" ").toLowerCase();

        const haystackTokens = relevanceTokens(haystack);
        let shared = 0;
        for (const word of q) if (haystackTokens.has(word)) shared += 1;
        const score = q.size > 0 && haystackTokens.size > 0 ? shared / Math.min(q.size, haystackTokens.size) : 0;

        return { episode, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return scored;
  }

  /**
   * Get all episodic memories, optionally filtered by tags or resolved status.
   */
  getEpisodicMemories(filter?: { tags?: string[]; resolved?: boolean; projectId?: string }): import("./types.js").EpisodicMemory[] {
    let episodes = Array.from(this.episodicStore.values());

    if (filter?.tags && filter.tags.length > 0) {
      episodes = episodes.filter(e => filter.tags!.some(tag => e.tags.includes(tag)));
    }
    if (filter?.resolved !== undefined) {
      episodes = episodes.filter(e => e.resolved === filter.resolved);
    }
    if (filter?.projectId) {
      episodes = episodes.filter(e => e.projectId === filter.projectId);
    }

    // Sort by start time, most recent first
    return episodes.sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * Find episodes related to a specific problem or error.
   */
  findEpisodesByProblem(problem: string, limit = 5): import("./types.js").EpisodicMemory[] {
    const results = this.searchEpisodic(problem, limit);
    return results.map(r => r.episode);
  }

  /**
   * Update the proprioceptive capability record for a domain.
   */
  recordDomainOutcome(domain: string, success: boolean, failurePattern?: string): void {
    const current = this.selfModel.domains[domain] ?? {
      reliabilityScore: 0.8,
      sampleCount: 0,
      knownFailurePatterns: [],
      recommendedStrategies: [],
    };

    const newSampleCount = current.sampleCount + 1;
    // Moving average update
    const weight = 1 / Math.min(newSampleCount, 10);
    const outcomeVal = success ? 1.0 : 0.0;
    const newScore = current.reliabilityScore * (1 - weight) + outcomeVal * weight;

    if (!success && failurePattern && !current.knownFailurePatterns.includes(failurePattern)) {
      current.knownFailurePatterns.push(failurePattern);
    }

    this.selfModel.domains[domain] = {
      reliabilityScore: Number(newScore.toFixed(3)),
      sampleCount: newSampleCount,
      knownFailurePatterns: current.knownFailurePatterns,
      recommendedStrategies: current.recommendedStrategies,
    };
  }

  getSnapshot(): CognitiveMemoryStateSnapshot {
    return {
      l0: {
        tensions: Array.from(this.activeTensions.values()),
        selfModel: JSON.parse(JSON.stringify(this.selfModel)),
        activeTaskTrace: this.activeTaskTrace,
      },
      l1: Array.from(this.l1HotCache.values()),
      l2: Array.from(this.l2WarmStore.values()),
      l3: Array.from(this.l3ColdArchive.values()),
      episodic: Array.from(this.episodicStore.values()),
      stats: { ...this.stats },
    };
  }

  /**
   * Get full memory bodies for specific IDs.
   * Used for streaming injection: fetch bodies for triggered memories after index is returned.
   */
  getMemoryBodies(ids: string[]): Map<string, string> {
    const result = new Map<string, string>();
    for (const id of ids) {
      const item = this.l1HotCache.get(id) ?? this.l2WarmStore.get(id) ?? this.l3ColdArchive.get(id);
      if (item) {
        result.set(id, item.content);
      }
    }
    return result;
  }

  loadSnapshot(snapshot: CognitiveMemoryStateSnapshot): void {
    this.activeTensions.clear();
    for (const t of snapshot.l0.tensions) {
      this.activeTensions.set(t.id, t);
    }
    this.selfModel = snapshot.l0.selfModel;
    this.activeTaskTrace = snapshot.l0.activeTaskTrace;

    this.l1HotCache.clear();
    for (const m of snapshot.l1) {
      this.l1HotCache.set(m.id, m);
    }

    this.l2WarmStore.clear();
    for (const m of snapshot.l2) {
      this.l2WarmStore.set(m.id, m);
    }

    this.l3ColdArchive.clear();
    for (const m of snapshot.l3) {
      this.l3ColdArchive.set(m.id, m);
    }

    // Load episodic memories if present in snapshot
    this.episodicStore.clear();
    if (snapshot.episodic) {
      for (const e of snapshot.episodic) {
        this.episodicStore.set(e.id, e);
      }
    }

    this.stats = { ...snapshot.stats };
  }

  private applyArbiterDecision(evaluation: ArbiterEvaluationResult): void {
    // 1. Promotions to L1
    for (const p of evaluation.promotions) {
      const memory = this.l2WarmStore.get(p.memoryId) ?? this.l3ColdArchive.get(p.memoryId);
      if (memory) {
        memory.tier = "L1";
        memory.metadata.lastAccessedAt = Date.now();
        memory.metadata.accessCount += 1;
        this.l1HotCache.set(memory.id, memory);
        this.l2WarmStore.delete(memory.id);
        this.l3ColdArchive.delete(memory.id);
      }
    }

    // 2. Demotions to L2
    for (const d of evaluation.demotions) {
      const memory = this.l1HotCache.get(d.memoryId);
      if (memory) {
        memory.tier = "L2";
        this.l2WarmStore.set(memory.id, memory);
        this.l1HotCache.delete(memory.id);
      }
    }

    // 3. New Tensions
    for (const t of evaluation.detectedTensions) {
      const tensionId = `tension-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      this.addTension({
        id: tensionId,
        status: "active",
        claimA: { source: "current conversation", statement: t.claimA, timestamp: Date.now() },
        claimB: { source: "known state / files", statement: t.claimB, timestamp: Date.now() },
        impact: t.impact,
        taskRelevance: 1.0,
        actionableQuestion: t.actionableQuestion,
        projectId: this.projectId,
        agentId: this.agentId,
        agentType: this.agentType,
      });
    }

    // 4. Self-Model Updates
    if (evaluation.selfModelUpdate) {
      const { domain, success, failurePatternObserved } = evaluation.selfModelUpdate;
      if (success !== undefined) {
        this.recordDomainOutcome(domain, success, failurePatternObserved);
      }
    }
  }

  /**
   * Fast default heuristic arbiter when an LLM arbiter model is not supplied.
   * Includes trajectory prediction for anticipatory prefetch.
   */
  private runHeuristicArbiter(
    params: {
      userMessage: string;
      assistantResponse: string;
      recentToolCalls?: Array<{ name: string; input?: Record<string, unknown> }>;
      recentFilePaths?: string[];
      gitUncommittedFiles?: string[];
    },
    candidates: Array<{ id: string; bookmark: string; domains: string[] }>
  ): ArbiterEvaluationResult {
    const promotions: ArbiterEvaluationResult["promotions"] = [];
    const demotions: ArbiterEvaluationResult["demotions"] = [];

    const turn = relevanceTokens(`${params.userMessage} ${params.assistantResponse}`);
    const scored = candidates
      .map((candidate) => ({
        candidate,
        score: overlapScore(
          turn,
          relevanceTokens(`${candidate.bookmark} ${candidate.domains.join(" ")}`),
        ),
      }))
      .filter((entry) => entry.score > PROMOTE_THRESHOLD)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    for (const { candidate, score } of scored) {
      promotions.push({
        memoryId: candidate.id,
        targetTier: "L1",
        signalType: "anticipatory",
        urgency: Math.min(1, score),
      });
    }

    for (const item of this.l1HotCache.values()) {
      const relevant =
        overlapScore(turn, relevanceTokens(`${item.bookmark} ${item.metadata.domains.join(" ")}`)) > 0;
      if (!relevant && this.l1HotCache.size > DEMOTE_ABOVE) {
        demotions.push({
          memoryId: item.id,
          targetTier: "L2",
          reason: "Not referenced in recent turns",
        });
      }
    }

    // Trajectory prediction: anticipate next turn's needs
    const trajectoryPrediction = this.predictTrajectory(params);

    // Prefetch predicted memories into L1
    const prefetchPromotions = this.prefetchMemories(trajectoryPrediction);
    promotions.push(...prefetchPromotions);

    if (process.env.NAH_MEMORY_DEBUG) {
      console.log(
        `    [arbiter] scored=${JSON.stringify(scored.map((e) => ({ id: e.candidate.id, score: Number(e.score.toFixed(2)) })))} promotions=${promotions.length} demotions=${demotions.length}`,
      );
      if (trajectoryPrediction.confidence > 0) {
        console.log(
          `    [arbiter] trajectory: domains=${trajectoryPrediction.predictedDomains.join(",")} files=${trajectoryPrediction.predictedFiles.join(",")} prefetch=${trajectoryPrediction.prefetchMemoryIds.length} confidence=${trajectoryPrediction.confidence.toFixed(2)}`,
        );
      }
    }

    return { promotions, demotions, pins: [], detectedTensions: [], trajectoryPrediction };
  }

  /**
   * Predict the next turn's trajectory based on tool calls, file accesses, and git status.
   */
  private predictTrajectory(params: {
    userMessage: string;
    assistantResponse: string;
    recentToolCalls?: Array<{ name: string; input?: Record<string, unknown> }>;
    recentFilePaths?: string[];
    gitUncommittedFiles?: string[];
  }): TrajectoryPrediction {
    const predictedDomains: string[] = [];
    const predictedFiles: string[] = [];
    const prefetchMemoryIds: string[] = [];

    // 1. Tool call patterns
    const toolCalls = params.recentToolCalls ?? [];
    const hasEdit = toolCalls.some((t) => t.name === "edit" || t.name === "write");
    const hasRead = toolCalls.some((t) => t.name === "read");
    const hasBash = toolCalls.some((t) => t.name === "bash");
    const hasTaskTool = toolCalls.some((t) => t.name === "task_ledger");
    const hasTest = toolCalls.some((t) => t.name === "bash" && JSON.stringify(t.input).includes("test"));
    const hasLint = toolCalls.some((t) => t.name === "bash" && JSON.stringify(t.input).includes("lint"));
    const hasTypecheck = toolCalls.some((t) => t.name === "bash" && JSON.stringify(t.input).includes("typecheck"));

    if (hasEdit) {
      predictedDomains.push("testing", "validation");
      // After edit, likely to run tests
      if (!hasTest) predictedDomains.push("test-run");
    }
    if (hasRead) {
      // Reading files often precedes editing them
      predictedDomains.push("editing");
    }
    if (hasTaskTool) {
      predictedDomains.push("task-tracking");
    }
    if (hasBash && !hasTest && !hasLint && !hasTypecheck) {
      predictedDomains.push("exploration");
    }

    // 2. File access patterns - extract directories from recent file paths
    const recentDirs = new Set<string>();
    for (const filePath of params.recentFilePaths ?? []) {
      const dir = filePath.split("/").slice(0, -1).join("/");
      if (dir) recentDirs.add(dir);
    }

    // Predict editing in recently read directories
    for (const dir of recentDirs) {
      predictedFiles.push(`${dir}/*`);
      // Infer domain from directory name
      const domain = this.inferDomainFromPath(dir);
      if (domain) predictedDomains.push(domain);
    }

    // 3. Git uncommitted files - work likely continues there
    for (const file of params.gitUncommittedFiles ?? []) {
      predictedFiles.push(file);
      const domain = this.inferDomainFromPath(file);
      if (domain) predictedDomains.push(domain);
    }

    // 4. Find relevant memories to prefetch based on predicted domains/files
    const allPredictedTerms = [
      ...predictedDomains,
      ...predictedFiles.map((f) => f.split("/").pop() ?? "").filter(Boolean),
    ];

    for (const term of allPredictedTerms) {
      const termTokens = relevanceTokens(term);
      if (termTokens.size === 0) continue;

      for (const item of this.l2WarmStore.values()) {
        const itemTokens = relevanceTokens(`${item.content} ${item.metadata.domains.join(" ")}`);
        const score = overlapScore(termTokens, itemTokens);
        if (score > 0.3 && !prefetchMemoryIds.includes(item.id)) {
          prefetchMemoryIds.push(item.id);
        }
      }
      // Also check L3 for high-value memories
      for (const item of this.l3ColdArchive.values()) {
        const itemTokens = relevanceTokens(`${item.content} ${item.metadata.domains.join(" ")}`);
        const score = overlapScore(termTokens, itemTokens);
        if (score > 0.4 && !prefetchMemoryIds.includes(item.id)) {
          prefetchMemoryIds.push(item.id);
        }
      }
    }

    // Deduplicate
    const uniqueDomains = [...new Set(predictedDomains)];
    const uniqueFiles = [...new Set(predictedFiles)];
    const uniquePrefetch = [...new Set(prefetchMemoryIds)].slice(0, 5); // Limit prefetch

    // Confidence based on signal strength
    let confidence = 0;
    if (hasEdit) confidence += 0.4;
    if (recentDirs.size > 0) confidence += 0.3;
    if ((params.gitUncommittedFiles ?? []).length > 0) confidence += 0.2;
    if (toolCalls.length > 0) confidence += 0.1;
    confidence = Math.min(1, confidence);

    return {
      predictedDomains: uniqueDomains,
      predictedFiles: uniqueFiles,
      prefetchMemoryIds: uniquePrefetch,
      confidence,
    };
  }

  /**
   * Infer domain from file path.
   */
  private inferDomainFromPath(path: string): string | null {
    const lower = path.toLowerCase();
    if (lower.includes("test") || lower.includes("spec")) return "testing";
    if (lower.includes("auth") || lower.includes("login") || lower.includes("session")) return "auth";
    if (lower.includes("db") || lower.includes("database") || lower.includes("prisma") || lower.includes("migration")) return "database";
    if (lower.includes("api") || lower.includes("route") || lower.includes("endpoint")) return "api";
    if (lower.includes("ui") || lower.includes("component") || lower.includes("css") || lower.includes("style")) return "frontend";
    if (lower.includes("build") || lower.includes("vite") || lower.includes("webpack") || lower.includes("turbo")) return "build";
    if (lower.includes("git") || lower.includes("workflow") || lower.includes("ci")) return "devops";
    return null;
  }

  /**
   * Promote predicted memories to L1 for next-turn prefetch.
   */
  private prefetchMemories(prediction: TrajectoryPrediction): ArbiterEvaluationResult["promotions"] {
    const promotions: ArbiterEvaluationResult["promotions"] = [];

    for (const memoryId of prediction.prefetchMemoryIds) {
      // Check L2 first
      const memory = this.l2WarmStore.get(memoryId) ?? this.l3ColdArchive.get(memoryId);
      if (memory && !this.l1HotCache.has(memoryId)) {
        promotions.push({
          memoryId,
          targetTier: "L1",
          signalType: "anticipatory",
          urgency: prediction.confidence,
        });
        // Actually promote it now (the arbiter evaluation will apply it)
        memory.tier = "L1";
        this.l1HotCache.set(memory.id, memory);
        this.l2WarmStore.delete(memory.id);
        this.l3ColdArchive.delete(memory.id);
      }
    }

    return promotions;
  }

  private async autoExtractTurnMemory(userMsg: string, assistantReply: string): Promise<void> {
    // If user provided a critical rule or config preference, store as warm memory
    const preferenceMatch = userMsg.match(/(?:always|never|make sure to|remember to|use)\s+([^\.\n]+)/i);
    if (preferenceMatch && preferenceMatch[1]) {
      const id = `mem-pref-${Date.now()}`;
      const statement = preferenceMatch[1].trim();
      if (isInteractionScoped(`User preference: ${statement}`)) return;
      await this.addMemory({
        id,
        content: `User preference: ${statement}`,
        bookmark: `User preference: ${statement.slice(0, 80)}`,
        tier: "L1", // Pre-stage directly into hot cache
        metadata: {
          domains: this.selfModel.activeDomains,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
          accessCount: 1,
          projectId: this.projectId,
          agentId: this.agentId,
          agentType: this.agentType,
        },
        projectId: this.projectId,
        agentId: this.agentId,
        agentType: this.agentType,
      }, "L1");
    }
  }
}
