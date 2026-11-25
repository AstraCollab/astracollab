# Compaction Reference

## Overview

**Auto-compaction** prevents L3 (cold archive) from growing unbounded. It clusters memories by domain, summarizes large clusters using an LLM, and promotes **convention summaries** to L2 (warm store).

---

## When It Runs

**Automatic (configured in constructor):**
```typescript
compaction: {
  model: compactionModel,              // Required: LanguageModel (Vercel AI SDK)
  minClusterSize: 20,                  // Minimum memories per cluster to summarize
  autoCompactThreshold: 500,           // L3 size trigger
  autoCompactInterval: 50,             // Turns between checks
}
```

**Manual:**
```typescript
const result = await memory.compactL3();
// Returns CompactionResult
```

---

## Algorithm

```
1. Check: L3.size >= autoCompactThreshold AND turns % autoCompactInterval === 0
2. Cluster L3 memories by domain (metadata.domains[0] or "general")
3. For each cluster >= minClusterSize:
   a. Build prompt with all memory contents in cluster
   b. Call model to extract: convention (generalizable rule), summary (concise)
   c. If convention detected:
      - Create MemoryItem in L2: "Project convention (domain): summary"
      - Tag: domains: [domain, "convention"], isGuardrail: true
      - Archive (delete) cluster memories from L3
   d. Else: leave cluster in L3
4. Return CompactionResult { summarized, archived, conventionsCreated, clusters[] }
```

---

## Compaction Prompt

```typescript
const COMPACTION_PROMPT = `
You are analyzing a cluster of memories from the same domain to extract a project convention.

Memories:
{memories.map((m, i) => `${i+1}. ${m.content}`).join("\n")}

Task: 
1. Is there a generalizable convention/rule/pattern here? (e.g., "Always use X for Y", "Naming convention: X", "Architecture pattern: X")
2. If yes, write a ONE-SENTENCE convention statement.
3. Write a 2-3 sentence summary of the cluster.

Output JSON:
{
  "convention": "string or null",
  "summary": "string"
}
`;
```

---

## Result Application

```typescript
// For each cluster with convention:
for (const cluster of result.clusters) {
  // Remove from L3
  for (const id of cluster.memoryIds) {
    memory.l3ColdArchive.delete(id);
  }
  
  // Add to L2 as convention
  if (cluster.convention && cluster.summary) {
    const id = `conv-${Date.now()}-${Math.random().toString(36).slice(2,7)}`;
    memory.l2WarmStore.set(id, {
      id,
      content: `Project convention (${cluster.domain}): ${cluster.summary}`,
      bookmark: `Convention: ${cluster.summary.slice(0,80)}`,
      tier: "L2",
      metadata: {
        domains: [cluster.domain, "convention"],
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
        accessCount: 0,
        projectId, agentId, agentType,
        isGuardrail: true,
      },
    });
  }
}
```

---

## Convention Memories

| Property | Value |
|----------|-------|
| `tier` | L2 (warm, eligible for promotion) |
| `domains` | `[originalDomain, "convention"]` |
| `isGuardrail` | `true` (treated as weak-domain guardrail) |
| `content` | `"Project convention (domain): summary"` |
| `bookmark` | `"Convention: summary..."` |

**Effect:** Conventions behave like weak-domain guardrails — injected when agent works in that domain, promoting best practices.

---

## Configuration

```typescript
const memory = new CognitiveMemory({
  compaction: {
    model: myModel,                    // Required: any Vercel AI SDK LanguageModel
    minClusterSize: 20,                // Don't summarize tiny clusters
    autoCompactThreshold: 500,         // Trigger when L3 has 500+ items
    autoCompactInterval: 50,           // Check every 50 turns
  },
});
```

**Disable:** Omit `compaction` or set `model: null`.

---

## Model Selection

| Model Type | Recommendation |
|------------|----------------|
| **Small/Fast** (Gemini Flash, GPT-4o-mini, Haiku) | ✅ Good for summarization, low cost |
| **Large** (Opus, GPT-4, Sonnet) | Overkill, higher latency/cost |
| **Local** (Ollama, LM Studio) | ✅ Works if compatible with Vercel AI SDK |

**Token usage:** ~500-2000 input tokens per cluster, ~100-300 output tokens.

---

## CompactionResult

```typescript
interface CompactionResult {
  summarized: number;          // Total memories processed
  archived: number;            // Memories removed from L3
  conventionsCreated: number;  // Convention summaries added to L2
  clusters: Array<{
    domain: string;
    memoryIds: string[];       // Archived IDs
    convention: boolean;       // True if convention extracted
    summary: string;           // Convention or cluster summary
  }>;
}
```

---

## Debugging

```bash
NAH_MEMORY_DEBUG=1 node your-agent.js

# Output:
#   [compaction] summarized=45 conventions=2 L3 size=1200
#   [compaction] skipped: L3 is empty
#   [compaction] failed: model call error
```

---

## Best Practices

1. **Set thresholds appropriately** — too low = frequent compaction (cost), too high = L3 bloat
2. **Use fast models** — compaction runs in background, speed matters
3. **Monitor conventions** — check `/memory stats` for `isGuardrail: true` count
4. **Seed known conventions** — add them directly to L2 at startup to bootstrap
5. **Persist snapshots** — `onPersist` captures compacted state