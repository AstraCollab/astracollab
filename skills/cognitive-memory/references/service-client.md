# Service Client Reference

## `Cogmem` Client (HTTP)

```typescript
import { createClient, Cogmem, CognitiveMemoryConfig } from "cogmemory";

const memory = createClient(config: CognitiveMemoryConfig);
// or: const memory = new Cogmem(config);
```

### Configuration

```typescript
interface CognitiveMemoryConfig {
  apiKey: string;                    // Required
  baseUrl?: string;                  // Default: COGNITIVE_MEMORY_URL env, then hosted service
  timeout?: number;                  // Per-request timeout ms
  retry?: number;                    // Retries for transient failures (0 = disable)
  debug?: boolean;                   // Log requests/responses (default: true)
  headers?: Record<string, string>;  // Additional headers
  projectId?: string;                // Default projectId for all requests
  agentId?: string;                  // Default agentId for all requests
  agentType?: string;                // Default agentType for all requests
}
```

---

## Resource-Based API

Each resource maps to a service endpoint group. Methods are 1:1 with endpoints.

### `memory.memories` — Memory CRUD

```typescript
// Create (learn)
const result = await memory.memories.create({
  items: Array<{ content, domains?, tier?, projectId, agentId, agentType? }>,
  sessionId?: string,
  projectId?, agentId?, agentType?, libraryId?
});
/* Returns: { stored: Memory[], mergedInto: Memory[], counts, rejected: RejectedStatement[] } */

// List
const list = await memory.memories.list({
  limit?, tier?, projectId?, agentId?, agentType?, libraryId?
});

// Get by ID
const mem = await memory.memories.get(id: string);

// Update
const updated = await memory.memories.update(id, { content, domains?, tier? });

// Delete
await memory.memories.delete(id: string);
```

---

### `memory.context` — Prompt Context Building

```typescript
const report = await memory.context.build({
  userMessage?: string;        // Drives triggers
  forceFull?: string[];        // Memory IDs to include body
  maxTokens?: number;          // Override default budget
  projectId?, agentId?, includeAllAgents?
});
/* Returns: ContextReport { text, entries[], totalTokens, truncated } */
```

---

### `memory.recall` — Search & Recall

```typescript
const response = await memory.recall.search({
  query: string;
  limit?;
  projectId?, agentId?, agentType?;
  includeAllAgents?: boolean;  // Cross-agent recall
  libraryId?
});
/* Returns: RecallResponse { results: RecallHit[], empty: boolean } */

// Helper: formatted for prompt injection
import { recallOrExplain } from "cogmemory";
const text = await recallOrExplain(memory, "query", { limit: 5, emptyMessage: "..." });
// Returns: "Remembered (3 matches):\n- content (domains) [L1, relevance 0.92]\n..."
```

---

### `memory.turns` — Turn Workflow

```typescript
// Full turn: context → generate → learn → record domain
const result = await memory.turns.learn({
  userMessage: string;
  assistantResponse: string;
  sessionId?;
  projectId?, agentId?
});
/* Returns: LearnResult { stored, mergedInto, counts, rejected } */

// Or use the helper (handles context building, error isolation)
import { runTurn } from "cogmemory";
const result = await runTurn(memory, {
  userMessage,
  run: async (context) => await model.generate(context + userMessage),
}, {
  sessionId,
  domain: "typescript",
  failurePattern: "type error",
  strategy: "narrow types",
  onLearn: (lr) => console.log(lr),
});
/* Returns: RunTurnResult { context, learning, learningSkipped? } */
```

---

### `memory.tensions` — Contradiction Tracking

```typescript
// List active tensions
const list = await memory.tensions.list({ projectId?, agentId? });

// Add tension
await memory.tensions.create({
  claimA, claimB, impact, actionableQuestion, projectId?, agentId?
});

// Resolve
await memory.tensions.resolve(id, { resolvedBy, pattern? });
```

---

### `memory.selfModel` — Proprioceptive Guardrails

```typescript
// Get self-model
const model = await memory.selfModel.get({ projectId?, agentId? });
/* Returns: SelfModel { calibrationFactor, activeDomains, domains, weakDomains } */

// Record domain outcome
await memory.selfModel.record({
  domain: string;
  success: boolean;
  failurePattern?: string;
  strategy?: string;
  projectId?, agentId?
});
```

---

### `memory.stats` — Observability

```typescript
const stats = await memory.stats.get({ projectId?, agentId? });
/* Returns: Stats {
  memories: { total, byTier, byProject, byAgent, sessions, firstStoredAt, lastAccessedAt },
  tensions: { active: number },
  weakDomains: Array<{ domain, reliabilityScore, sampleCount }>,
  recent: Memory[],
  activeTensions: Tension[]
} */

// Health check (no auth required)
import { fetchHealth } from "cogmemory";
const health = await fetchHealth(baseUrl);
/* Returns: Health { ok, service, version, extractor: "rules-only"|"rules+model", limits, problems[] } */
```

---

## Helpers (Composed Workflows)

### `runTurn(memory, input, options)`
**Best practice wrapper** — handles the full loop correctly.

```typescript
import { runTurn, TurnOptions, RunTurnResult } from "cogmemory";

const result = await runTurn(memory, {
  userMessage: "How do I configure TypeScript strict mode?",
  run: async (context) => await model.generate(context + userMessage),
}, {
  sessionId: "conv-123",
  domain: "typescript",
  failurePattern: undefined,  // or "type error" if failed
  strategy: undefined,        // or "enable strictNullChecks" if succeeded
  learn: true,                // false = retrieval only
  onLearn: (lr) => console.log(`Stored ${lr.counts.stored}, merged ${lr.counts.merged}`),
});
```

**Order (critical):**
1. Build context **before** model runs (keyed on userMessage)
2. Run model
3. Learn from finished exchange
4. Record domain outcome (updates self-model)

**Errors in steps 3-4 never fail the turn** — logged via `onLearn` and `learningSkipped`.

---

### `recallOrExplain(memory, query, options)`
**Formatted recall for prompt injection.**

```typescript
const text = await recallOrExplain(memory, "typescript strict mode", {
  limit: 5,
  emptyMessage: "Nothing in memory matches. If you were not told, say so rather than guessing."
});
/* Returns:
"Remembered (3 matches):
- content (domains) [L1, relevance 0.92]
- content (domains) [L2, relevance 0.71]
..."
*/
```

---

### `seedMemories(memory, options)`
**Idempotent bulk insert** — for migrations, first run, known facts.

```typescript
import { seedMemories, SeedOptions } from "cogmemory";

const result = await seedMemories(memory, {
  facts: [
    "Project uses TypeScript strict mode",
    "API base URL is https://api.example.com/v1",
    "Authentication uses JWT with 15min expiry"
  ],
  sessionId: "initial-seed",
  projectId: "my-project",
  agentId: "setup-agent",
  agentType: "coding",
});
/* Returns: { stored: Memory[], merged: Memory[], rejected: RejectedStatement[] } */
```

---

## Service Deployment

The Cognitive Memory service is a separate HTTP server. See `references/service.md` for:
- Running locally (`docker compose up`)
- Environment variables
- API key management
- Scaling considerations

---

## Error Handling

```typescript
import { CognitiveMemoryError } from "cogmemory";

try {
  await memory.memories.create({...});
} catch (e) {
  if (e instanceof CognitiveMemoryError) {
    console.error(e.message, e.requiredScope, e.resource, e.id, e.issues);
  }
}
```

**Common errors:**
- `401` — Invalid/expired API key
- `403` — Missing required scope (`memories:write`, `stats:read`, etc.)
- `404` — Resource not found
- `422` — Validation failed (check `issues[]`)
- `429` — Rate limited (retry with backoff)
- `500` — Server error (retry)