# Architecture Reference

## Four-Tier Memory Hierarchy (L0-L3)

The in-process engine implements a **4-tier cache** inspired by CPU cache hierarchies and Letta's MemFS, but with cognitive primitives unique to cogmemory.

### L0: Pinned Core State (Always in Prompt)
**Token budget:** `maxL0Tokens` (default 2000)

| Component | Description |
|-----------|-------------|
| **Active Tensions** | Pinned contradictions detected between user statements and known state. Never evicted while active. Full body included. |
| **Proprioceptive Self-Model** | Domain reliability scores. Guardrail warnings injected when reliability < 75%. |
| **Active Task Trace** | Current task context (optional, set by arbiter). |

**Never evicted.** L0 is the cognitive "working memory" — the agent's current mental state.

---

### L1: Hot Cache (Pre-Staged for Next Turn)
**Token budget:** `maxL1Tokens` (default = `maxTotalTokens` = 2000)

- Memories the arbiter predicts will be needed in the **immediate next turn**
- Populated by: arbiter promotions (anticipatory, tension, proprioceptive, recency), fresh extractions from last turn
- **Index always included** (gist + domains), **body included only when triggered**
- Eviction: LRU → demoted to L2

**Purpose:** Sub-millisecond `planInjection()` — zero added TTFT latency.

---

### L2: Warm Storage (Candidates for Promotion)
**Token budget:** `maxL2Tokens` (default 20000)

- Memories worth keeping but not hot enough for L1
- Populated by: demotions from L1, extractions awaiting arbiter evaluation, convention summaries from L3 compaction
- **Full content searchable** via `search()` (lexical + optional semantic)
- Eviction: LRU → demoted to L3

**Purpose:** The arbiter's candidate pool. Large enough to hold project context.

---

### L3: Cold Archive (Historical, Loaded on Demand)
**Token budget:** `maxL3Tokens` (default 50000)

- Long-term storage, compacted periodically
- Populated by: demotions from L2
- **Auto-compaction** clusters by domain, summarizes into **conventions** (promoted to L2)
- Eviction: LRU → **dropped permanently** (unless compacted)

**Purpose:** Unbounded history without unbounded growth.

---

### Episodic Memory (Debugging Sessions)
**Separate store**, not part of L0-L3 tiering.

| Field | Description |
|-------|-------------|
| `title` | Human-readable summary |
| `problem` | The issue being debugged |
| `steps[]` | Action, thought, outcome, observation, files, timestamp, duration |
| `resolution` | Summary, root cause, fix |
| `tags[]` | Categorization |
| `resolved` | Boolean |
| `relatedMemoryIds[]` | Links to semantic memories |

**Use case:** "How did I fix the auth bug last month?" → search episodic → replay steps.

---

## Cognitive Primitives

### Tension Tracking (Knowledge Contradictions)
```typescript
interface KnowledgeTension {
  id: string;
  status: "active" | "latent" | "resolved";
  claimA: { source: string; statement: string; timestamp: number };
  claimB: { source: string; statement: string; timestamp: number };
  impact: "low" | "medium" | "critical";
  actionableQuestion: string;  // What to ask to resolve
  resolution?: { resolvedAt, resolvedBy, pattern };
}
```

- **Active tensions** → L0 (full body in every prompt)
- **Detected by:** arbiter (model-backed) or fast-gate (regex on user message)
- **Auto-resolved** when user's correction verified in code (file match)
- **Resolution pattern** → stored for future guardrails

---

### Proprioceptive Self-Model (Domain Reliability)
```typescript
interface DomainCapability {
  reliabilityScore: number;     // 0.0-1.0, moving average
  sampleCount: number;
  knownFailurePatterns: string[];
  recommendedStrategies: string[];
}
```

- Tracks **per-domain success rate** (e.g., "auth", "db-migration", "css")
- **Guardrail injected** when reliability < 75% (L0, full body)
- Updated by: `recordDomainOutcome(domain, success, failurePattern?)`
- Arbiter can emit `selfModelUpdate` to adjust

---

### Trajectory Prediction (Anticipatory Prefetch)
Arbiter predicts next turn's needs from:
- **Tool call patterns** (edit → test, read → edit, task_ledger → task-tracking)
- **Recent file paths** (directory → infer domain)
- **Git uncommitted files** (work continues there)

**Output:** `predictedDomains`, `predictedFiles`, `prefetchMemoryIds` → promoted to L1

---

### Arbiter (Promotion/Demotion Engine)
**Two modes:**

| Mode | Description |
|------|-------------|
| **Heuristic** (default, free) | Lexical overlap scoring, trajectory prediction, no model calls |
| **Model-backed** | LLM evaluates candidates, emits promotions/demotions/tensions/self-model updates |

**Signals:**
- `anticipatory` — trajectory prediction matched
- `tension` — related to active contradiction
- `proprioceptive` — weak domain guardrail
- `recency` — recently accessed

---

## Data Flow Per Turn

```
USER MESSAGE
    │
    ▼
planInjection(userMessage)  ◄── L0 (tensions, self-model) + L1 (index + triggered bodies)
    │                           Returns: { text, entries[], totalTokens, truncated }
    ▼
MODEL GENERATES RESPONSE
    │
    ▼
postTurnAsync({ userMessage, assistantResponse, toolCalls, filePaths, gitFiles })
    │
    ├─▶ Update trajectory context (toolCalls, filePaths, gitFiles)
    ├─▶ Update active domains (selfModel.activeDomains)
    ├─▶ Arbiter evaluates L2 candidates → promotions/demotions/tensions/self-model
    ├─▶ Extract memories from turn (model-backed or regex fallback)
    │     ├─▶ Recall similar from all tiers
    │     ├─▶ Reconcile (merge/replace/reject/add) via model or byte-identical check
    │     └─▶ Add to L1 (fresh = relevant by definition)
    ├─▶ Enforce budgets (L1→L2→L3 demotion, L3 drop)
    ├─▶ Auto-compact L3 if threshold reached
    └─▶ Persist snapshot (onPersist callback)
```

---

## Token Economics

| Budget | Default | Purpose |
|--------|---------|---------|
| `maxTotalTokens` | 2000 | Ceiling for **entire injection** (index + bodies) |
| `maxL0Tokens` | 2000 | L0 never exceeds this (tensions + self-model) |
| `maxL1Tokens` | = maxTotalTokens | L1 hot cache fits in injection |
| `maxL2Tokens` | 20000 | Warm store, not directly injected |
| `maxL3Tokens` | 50000 | Cold archive, compacted |

**Index vs Body:** Index (gist) always shown. Body only for: trigger match, tension, guardrail. This is the **progressive disclosure** pattern (Claude Code MEMORY.md, Letta).

---

## Persistence & Snapshots

```typescript
interface CognitiveMemoryStateSnapshot {
  l0: { tensions: KnowledgeTension[]; selfModel: ProprioceptiveSelfModel; activeTaskTrace: string };
  l1: MemoryItem[];
  l2: MemoryItem[];
  l3: MemoryItem[];
  episodic: EpisodicMemory[];
  stats: { totalTurnsProcessed, predictionsHit, predictionsTotal, tensionsDetected };
}
```

- **Serializable JSON** — save to file, DB, HTTP endpoint
- **`loadSnapshot()`** restores exact state (Map → Map)
- **`onPersist`** called after every `postTurnAsync` (non-blocking)

---

## Comparison to Other Systems

| Feature | cogmemory | mem0 | agentmemory | Letta |
|---------|-----------|------|-------------|-------|
| In-process (zero latency) | ✅ | ❌ | ❌ | ❌ |
| 4-tier cache (L0-L3) | ✅ | ❌ | ❌ | ❌ |
| Tension tracking | ✅ | ❌ | ❌ | ❌ |
| Proprioceptive self-model | ✅ | ❌ | ❌ | ✅ (weak) |
| Trajectory prediction | ✅ | ❌ | ❌ | ❌ |
| Arbiter promotion | ✅ | ❌ | ❌ | ❌ |
| Auto-compaction → conventions | ✅ | ❌ | ✅ (summarize) | ❌ |
| Episodic (debugging sessions) | ✅ | ❌ | ❌ | ❌ |
| Deterministic lexical relevance | ✅ | ❌ (vector) | ✅ (BM25) | ❌ |
| Optional semantic (hybrid) | ✅ | ✅ | ✅ | ✅ |
| Multi-agent (service mode) | ✅ | ✅ | ✅ | ✅ |
| Snapshot persistence | ✅ | ❌ | ❌ | ✅ (MemFS/git) |