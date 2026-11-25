# In-Process Engine Reference

## `CognitiveMemory` Class

```typescript
import { CognitiveMemory, CognitiveMemoryOptions } from "cogmemory";

const memory = new CognitiveMemory(options: CognitiveMemoryOptions);
```

### Constructor Options

```typescript
interface CognitiveMemoryOptions {
  // Identity (required for multi-project/agent isolation)
  projectId: string;
  agentId: string;
  agentType?: string;  // "coding" | "research" | "support" | custom

  // Token budgets
  maxL0Tokens?: number;      // default: 2000
  maxL1Tokens?: number;      // default: maxTotalTokens (2000)
  maxL2Tokens?: number;      // default: 20000
  maxL3Tokens?: number;      // default: 50000
  maxTotalTokens?: number;   // default: 2000 (injection ceiling)

  // Arbiter: promotion/demotion/tension/self-model decisions
  arbiter?: ArbiterFn;       // undefined = heuristic (free)

  // Initial self-model (domain reliability priors)
  initialSelfModel?: Partial<ProprioceptiveSelfModel>;

  // Auto-extract from turns (default: true)
  autoExtractMemories?: boolean;

  // Model-backed extraction (preferred over regex)
  extract?: (turn: { userMessage: string; assistantResponse: string }) => Promise<{
    memories: Array<{ content: string; domains?: string[] }>;
    tensions?: Array<{ claimA: string; claimB: string; impact: "low"|"medium"|"critical"; actionableQuestion: string }>;
  }>;

  // Model-backed reconciliation (merge/replace/reject)
  reconcile?: (input: { items: Array<{ candidate: string; remember: string[] }> }) => Promise<MemoryReconciliation[]>;

  // Persistence callback (called after each postTurnAsync)
  onPersist?: (state: CognitiveMemoryStateSnapshot) => Promise<void> | void;

  // Embedding provider for hybrid search
  embeddingProvider?: EmbeddingProvider;
  lexicalWeight?: number;    // default: 0.7
  semanticWeight?: number;   // default: 0.3

  // L3 auto-compaction
  compaction?: {
    model?: LanguageModel;           // required for compaction
    minClusterSize?: number;         // default: 20
    autoCompactThreshold?: number;   // default: 500 (L3 size)
    autoCompactInterval?: number;    // default: 50 (turns)
  };

  // Episodic memory (debugging sessions)
  episodic?: {
    maxEpisodes?: number;     // default: 1000
    autoRecord?: boolean;     // default: true
    minSteps?: number;        // default: 3
  };
}
```

---

## Core Methods

### `planInjection(options): MemoryInjectionReport`
**Sub-millisecond, synchronous.** Builds the prompt context block.

```typescript
const report = memory.planInjection({
  userMessage?: string;        // Drives trigger matching
  forceFull?: Iterable<string>; // Memory IDs to include body regardless of tier
  indexOnly?: boolean;         // Only gist lines, no bodies
});

/* Returns:
{
  text: string;           // Prepend to system prompt (empty if nothing)
  entries: MemoryInjectionEntry[];  // What was included, why, token cost
  totalTokens: number;
  truncated: boolean;     // Budget forced something out
}
*/
```

**Inclusion Reasons (token cost order):**
1. `trigger` — unseen identifier in user message matched this memory → **body included**
2. `tension` — active contradiction → **body included**
3. `guardrail` — weak domain (<75% reliability) → **body included**
4. `index` — always-present gist line → **body withheld**

---

### `getPromptContext(userMessage?): string`
Convenience: `planInjection({ userMessage }).text`

---

### `search(query, limit=8): Array<{ item: MemoryItem; score: number }>`
**Synchronous, deterministic.** Lexical overlap scoring (no model).

```typescript
const results = memory.search("typescript interfaces", 10);
// Returns top matches across L1+L2+L3 with scores
```

**Scoring:** `overlapScore(queryTokens, itemTokens)` — Jaccard on distinctive tokens.
**Collapse:** Paraphrases collapsed to best-scoring instance (`COLLAPSE_THRESHOLD = 0.8`).

---

### `postTurnAsync(params): Promise<void>`
**Asynchronous, post-turn.** Call after model finishes streaming.

```typescript
await memory.postTurnAsync({
  userMessage: string;
  assistantResponse: string;
  detectedDomains?: string[];           // e.g., ["typescript", "testing"]
  recentToolCalls?: Array<{ name: string; input?: Record<string, unknown> }>;
  recentFilePaths?: string[];
  gitUncommittedFiles?: string[];
});
```

**Does:**
1. Updates trajectory context (tool calls, files, git)
2. Updates active domains
3. Runs arbiter on L2 candidates → promotions/demotions/tensions/self-model
4. Extracts memories from turn (model-backed or regex)
5. Reconciles extracted vs existing (merge/replace/reject/add)
6. Adds fresh memories to L1
7. Enforces budgets (L1→L2→L3 demotion)
8. Auto-compacts L3 if threshold reached
9. Calls `onPersist(snapshot)`

---

### `compactL3(): Promise<CompactionResult | null>`
**Manual trigger** for L3 → L2 convention summarization.

```typescript
const result = await memory.compactL3();
/* Returns:
{
  summarized: number;
  archived: number;
  conventionsCreated: number;
  clusters: Array<{
    domain: string;
    memoryIds: string[];
    convention: boolean;
    summary: string;
  }>;
}
*/
```

**Requires:** `compaction.model` configured in constructor.

---

### `getSnapshot(): CognitiveMemoryStateSnapshot`
**Serializable JSON** — save to file, DB, HTTP.

```typescript
const snap = memory.getSnapshot();
await fs.writeFile(".memory/snapshot.json", JSON.stringify(snap));
```

---

### `loadSnapshot(snapshot): void`
Restores exact state (all tiers, tensions, self-model, episodic, stats).

```typescript
const snap = JSON.parse(await fs.readFile(".memory/snapshot.json"));
memory.loadSnapshot(snap);
```

---

### `getMemoryBodies(ids: string[]): Map<string, string>`
**Streaming injection:** fetch bodies for triggered memories after index returned.

```typescript
const report = memory.planInjection({ userMessage });
const triggeredIds = report.entries.filter(e => e.reason === "trigger").map(e => e.id);
const bodies = memory.getMemoryBodies(triggeredIds);
// Stream bodies to model...
```

---

### Memory Management

```typescript
// Add directly (bypass extraction)
await memory.addMemory(item: MemoryItem, targetTier: "L1" | "L2" | "L3");

// Remove by ID (any tier)
memory.removeMemory(id: string): boolean;

// Tensions
memory.addTension(tension: KnowledgeTension): void;
memory.resolveTension(id: string, resolution: { resolvedBy: string; pattern: string }): boolean;
memory.resolveMatchingTensions(claim: string, filePath: string): number;

// Self-model
memory.recordDomainOutcome(domain: string, success: boolean, failurePattern?: string): void;

// Episodic
await memory.addEpisodicMemory(episode: EpisodicMemory): Promise<void>;
memory.searchEpisodic(query: string, limit?: number): Array<{ episode, score }>;
memory.getEpisodicMemories(filter?: { tags?, resolved?, projectId? }): EpisodicMemory[];
memory.findEpisodesByProblem(problem: string, limit?: number): EpisodicMemory[];
```

---

## Heuristic Arbiter (Default, Free)

When `arbiter` is undefined, a deterministic heuristic runs:

```typescript
// Promotes from L2→L1 if lexical overlap with turn > PROMOTE_THRESHOLD (0.15)
// Top 3 by score, urgency = score
// Demotes from L1→L2 if not referenced in recent turns and L1 size > DEMOTE_ABOVE (5)
// Predicts trajectory from tool calls / file paths / git
// Prefetches predicted memories into L1
```

**No model calls.** Good baseline; upgrade to model-backed for complex projects.

---

## Model-Backed Arbiter Signature

```typescript
type ArbiterFn = (params: {
  turnText: string;
  assistantReply: string;
  l0Prompt: string;                    // Active task trace
  l1Summaries: Array<{ id, bookmark, domains }>;
  candidates: Array<{ id, bookmark, domains, hasTension? }>;
  projectId: string;
  agentId: string;
  agentType?: string;
  recentToolCalls?: Array<{ name, input? }>;
  recentFilePaths?: string[];
  gitUncommittedFiles?: string[];
}) => Promise<ArbiterEvaluationResult>;

interface ArbiterEvaluationResult {
  promotions: Array<{ memoryId, targetTier: "L1", signalType: "anticipatory"|"tension"|"proprioceptive"|"recency", urgency: number }>;
  demotions: Array<{ memoryId, targetTier: "L2", reason }>;
  pins: Array<{ memoryId, targetTier: "L0", reason }>;
  detectedTensions: Array<{ claimA, claimB, impact, actionableQuestion }>;
  trajectoryPrediction?: TrajectoryPrediction;
  selfModelUpdate?: { domain, success?, failurePatternObserved? };
}
```

**Example implementation** (using Vercel AI SDK):
```typescript
import { generateText } from "ai";

const modelArbiter: ArbiterFn = async (params) => {
  const prompt = buildArbiterPrompt(params);
  const { text } = await generateText({ model: myModel, prompt });
  return parseArbiterResult(text);
};
```

---

## Fast Gate (Regex Contradiction Detection)

Runs **synchronously in `planInjection`** on user message:

```typescript
const gate = runFastGate(userMessage, recentFilePaths);
// Returns: { action: "inject_caution" | "auto_resolve" | "none", cautionNote?, matchedClaim?, matchedFile?, matchedLine? }
```

- Detects "actually X", "no, Y", "correction: Z" patterns
- If matched claim verified in recent file → auto-resolves related tensions
- Injects caution note in prompt if unverified

---

## Relevance Scoring (Shared)

```typescript
// Lexical tokens (distinctive words, no stopwords)
relevanceTokens(text: string): Set<string>;

// Overlap score (Jaccard-ish)
overlapScore(queryTokens, itemTokens): number;

// Similarity for collapse detection
similarity(a, b): number;

// Hybrid scoring (if embeddingProvider configured)
hybridScore(query, item, { lexicalWeight, semanticWeight }): HybridScoreResult;
```