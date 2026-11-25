---
name: cognitive-memory
description: >
  Cognitive Memory for agents: teaches how to install, configure, and use the
  cogmemory package (npm i cogmemory). Covers the in-process engine
  (CognitiveMemory class: 4-tier L0-L3 + episodic, tension tracking,
  proprioceptive self-model, arbiter-based promotion, trajectory prediction,
  auto-compaction) and the service client (Cogmem: HTTP, multi-agent).
  TRIGGER when: user mentions "cognitive memory", "cogmemory", "L0 L1 L2 L3",
  "tension tracking", "self-model", "trajectory prediction", "arbiter",
  "compaction", or needs persistent agent memory with these primitives.
  DO NOT TRIGGER when: user asks about mem0 (use mem0 skill), agentmemory
  (use agentmemory-architecture), or generic vector memory without these
  cognitive primitives.
license: MIT
metadata:
  author: AstraCollab
  version: "0.1.0"
  category: ai-memory
  tags: "memory, cognitive, agent, L0, L1, L2, L3, tension, self-model, trajectory, arbiter, compaction"
  cogmemory_tested_versions: "cogmemory >=0.0.1-beta.4"
compatibility: Node.js >=22.0.0, npm i cogmemory, optional peer deps: ai, zod, onnxruntime-node, @xenova/transformers
---

# Cognitive Memory Skill

> **Package:** `cogmemory` on npm (`npm i cogmemory`)
> **Version:** 0.0.1-beta.4+
> **Repo:** https://github.com/astracollab/astracollab-packages/tree/main/packages/cognitive-memory

This skill teaches agents how to use the **cogmemory** package — a cognitive memory layer with two modes:

1. **In-Process Engine** (`CognitiveMemory` class) — zero-latency, no network, deterministic relevance, 4-tier cache (L0-L3) + episodic memory, tension tracking, proprioceptive self-model, arbiter-based promotion, trajectory prediction, auto-compaction.
2. **Service Client** (`Cogmem` class) — HTTP client for the Cognitive Memory service, multi-agent, persistent, resource-based API.

---

## Quick Start

### Install the package
```bash
npm i cogmemory
# Optional peer dependencies for full features:
npm i ai zod onnxruntime-node @xenova/transformers
```

### Mode A: In-Process Engine (Zero Latency)
```typescript
import { CognitiveMemory, createEmbeddingProvider, OnnxEmbeddingProvider } from "cogmemory";

const memory = new CognitiveMemory({
  projectId: "my-project",
  agentId: "coding-agent",
  agentType: "coding",
  maxTotalTokens: 2000,
  // arbiter: undefined = heuristic (free), or provide model-backed function
  embeddingProvider: await createEmbeddingProvider({ type: "onnx" }),
  compaction: { model: myModel, autoCompactThreshold: 500 },
  onPersist: async (snap) => await fs.writeFile(".memory/snapshot.json", JSON.stringify(snap)),
});

// In your agent loop:
const context = memory.planInjection({ userMessage });
const response = await model.generate(context.text + userMessage);
await memory.postTurnAsync({ userMessage, assistantResponse: response, ... });
```

### Mode B: Service Client (Multi-Agent, Persistent)
```typescript
import { createClient, runTurn } from "cogmemory";

const memory = createClient({
  apiKey: process.env.COGMEM_API_KEY,
  baseUrl: "https://memory.myorg.com",
  projectId: "my-project",
  agentId: "coding-agent",
});

// Built-in workflow: retrieve → generate → learn → record domain outcome
const result = await runTurn(memory, {
  userMessage,
  run: async (ctx) => await model.generate(ctx + userMessage),
  domain: "typescript",
  onLearn: (lr) => console.log(`Learned ${lr.counts.stored} new, merged ${lr.counts.merged}`),
});
```

---

## Slash Commands

Use these in agents that support slash commands (Claude Code, Cursor, OpenCode, etc.):

| Command | Description |
|---------|-------------|
| `/memory init --mode local` | Scaffold in-process engine config |
| `/memory init --mode service` | Scaffold HTTP client config |
| `/memory context [--query]` | Show what would be injected this turn (`planInjection`) |
| `/memory recall "query"` | Search all tiers, formatted for prompt (`recallOrExplain`) |
| `/memory tensions` | List active tensions (L0 pinned contradictions) |
| `/memory self-model` | Show domain reliability scores (proprioceptive guardrails) |
| `/memory compact` | Trigger L3 → L2 convention summarization (`compactL3`) |
| `/memory snapshot save\|load` | Persist/restore full state (`getSnapshot` / `loadSnapshot`) |
| `/memory stats` | Memory counts by tier, tensions, weak domains |
| `/memory seed "fact1" "fact2"` | Idempotent bulk insert (`seedMemories`) |

---

## Core Concepts (Reference Files)

| File | Covers |
|------|--------|
| `references/architecture.md` | 4-tier L0-L3 + episodic, tensions, self-model, trajectory |
| `references/in-process-engine.md` | `CognitiveMemory` class: constructor, `planInjection`, `postTurnAsync`, `search`, `compactL3`, `getSnapshot`, `loadSnapshot` |
| `references/service-client.md` | `Cogmem` client: `memories`, `context`, `recall`, `turns`, `tensions`, `selfModel`, `stats` resources |
| `references/arbiter.md` | Heuristic vs model-backed arbiter, trajectory prediction, promotion/demotion signals |
| `references/compaction.md` | L3 auto-compaction, cluster summarization, convention extraction to L2 |
| `references/embeddings.md` | ONNX (local), HTTP (remote), NoOp (disabled) providers, hybrid scoring |
| `references/persistence.md` | `onPersist` callback strategies: file, SQLite, HTTP, custom |
| `references/migration.md` | Import from mem0, Letta MemFS, agentmemory |
| `references/service.md` | Running the Cognitive Memory HTTP service |

---

## Agent-Specific Integrations

| Agent | Integration |
|-------|-------------|
| **Claude Code** | `.claude/commands/memory.md` — `/memory context` prepends injection to prompt |
| **Cursor** | `.cursor/rules/cognitive-memory.mdc` — auto `postTurnAsync` on tool completion, tension warnings |
| **OpenCode** | Skill commands in TUI, sidebar stats panel |

Run `/memory init` to generate agent-specific files.

---

## Migration Helpers

```bash
# From mem0 export
npx tsx scripts/migrate-mem0.ts --input mem0-export.json --project my-project --agent migrated-agent

# From Letta MemFS
npx tsx scripts/migrate-letta.ts --memfs-path .letta/memory --project my-project --agent migrated-agent
```

---

## Benchmarks

```bash
# Run LoCoMo / LongMemEval against the actual package
npx tsx scripts/benchmark.ts --suite locomo --mode local
npx tsx scripts/benchmark.ts --suite longmemeval --mode service
```

---

## Configuration Reference

Generated by `/memory init`:

```typescript
// cognitive-memory.config.ts
import { CognitiveMemoryOptions } from "cogmemory";

export const cognitiveMemoryConfig: CognitiveMemoryOptions = {
  projectId: "my-project",
  agentId: "coding-agent",
  agentType: "coding",
  maxL0Tokens: 2000,      // Pinned: tensions + self-model
  maxL1Tokens: 2000,      // Hot cache: pre-staged for next turn
  maxL2Tokens: 20000,     // Warm: candidates for promotion
  maxL3Tokens: 50000,     // Cold: archive, compacted periodically
  maxTotalTokens: 2000,   // Injection ceiling per turn
  arbiter: undefined,     // or: (params) => myModelArbiter(params)
  extract: async (turn) => { /* model-backed extraction */ },
  reconcile: async ({ items }) => { /* model-backed merge/replace/reject */ },
  embeddingProvider: await createEmbeddingProvider({ type: "onnx" }),
  lexicalWeight: 0.7,
  semanticWeight: 0.3,
  compaction: { model: compactionModel, minClusterSize: 20, autoCompactThreshold: 500, autoCompactInterval: 50 },
  onPersist: async (snap) => { await fs.writeFile(".memory/snapshot.json", JSON.stringify(snap)); },
  episodic: { maxEpisodes: 1000, autoRecord: true, minSteps: 3 },
};
```

---

## Skill Graph

- **cognitive-memory** (this skill) — Reference: teaches the package
- **cognitive-memory-init** — Pipeline: scaffold config, install deps, generate agent files
- **cognitive-memory-migrate-mem0** — Pipeline: import from mem0 export
- **cognitive-memory-migrate-letta** — Pipeline: import from Letta MemFS
- **cognitive-memory-benchmark** — Pipeline: run LoCoMo/LongMemEval

Install sub-skills:
```bash
npx skills add https://github.com/astracollab/astracollab-packages --skill cognitive-memory-init
npx skills add https://github.com/astracollab/astracollab-packages --skill cognitive-memory-migrate-mem0
npx skills add https://github.com/astracollab/astracollab-packages --skill cognitive-memory-migrate-letta
npx skills add https://github.com/astracollab/astracollab-packages --skill cognitive-memory-benchmark
```

---

## When to Use This Skill

- User wants persistent agent memory with **cognitive primitives** (tensions, self-model, trajectory, 4-tier)
- User needs **zero-latency** in-process memory (no HTTP round-trip)
- User wants **deterministic relevance** (lexical overlap) with optional semantic boost
- User needs **auto-compaction** that extracts conventions from history
- User is migrating from **mem0**, **Letta**, or **agentmemory**
- User wants **multi-agent** memory via the HTTP service

## When NOT to Use This Skill

- User wants simple vector memory → use **mem0** skill
- User wants local server with MCP/REST → use **agentmemory-architecture** skill
- User wants LangGraph checkpointer → use **langgraph** memory docs