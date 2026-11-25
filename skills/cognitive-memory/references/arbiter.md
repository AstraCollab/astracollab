# Arbiter Reference

## Overview

The **Arbiter** decides what memories get promoted to L1 (hot cache), demoted to L2/L3, pinned to L0, and whether new tensions or self-model updates are created. It runs after every turn in `postTurnAsync`.

---

## Two Modes

| Mode | Cost | Quality | Use Case |
|------|------|---------|----------|
| **Heuristic** (default) | Free (no model) | Good baseline | Most projects, cost-sensitive |
| **Model-backed** | Model calls/turn | Higher precision | Complex domains, high-value agents |

---

## Heuristic Arbiter (Built-in)

**Logic:**
```typescript
// 1. Score L2 candidates by lexical overlap with turn
const scored = candidates.map(c => ({
  candidate: c,
  score: overlapScore(turnTokens, relevanceTokens(c.bookmark + " " + c.domains.join(" ")))
})).filter(e => e.score > PROMOTE_THRESHOLD)  // 0.15
 .sort((a,b) => b.score - a.score)
 .slice(0, 3);

// 2. Promote top 3 to L1
promotions = scored.map(e => ({
  memoryId: e.candidate.id,
  targetTier: "L1",
  signalType: "anticipatory",
  urgency: Math.min(1, e.score)
}));

// 3. Demote L1 items not referenced in turn (if L1 > 5)
demotions = l1Items.filter(item => 
  overlapScore(turnTokens, relevanceTokens(item.bookmark + " " + item.domains.join(" "))) === 0
).map(item => ({ memoryId: item.id, targetTier: "L2", reason: "Not referenced in recent turns" }));

// 4. Trajectory prediction → prefetch
trajectoryPrediction = predictTrajectory(params);
prefetchPromotions = prefetchMemories(trajectoryPrediction);
promotions.push(...prefetchPromotions);
```

**Signals:** `anticipatory` (trajectory), `recency` (referenced), `tension` (none in heuristic), `proprioceptive` (none in heuristic).

---

## Model-Backed Arbiter

### Signature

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
```

### Result Type

```typescript
interface ArbiterEvaluationResult {
  promotions: Array<{
    memoryId: string;
    targetTier: "L1";
    signalType: "anticipatory" | "tension" | "proprioceptive" | "recency";
    urgency: number;  // 0.0-1.0
  }>;
  demotions: Array<{
    memoryId: string;
    targetTier: "L2";
    reason: string;
  }>;
  pins: Array<{
    memoryId: string;
    targetTier: "L0";
    reason: string;
  }>;
  detectedTensions: Array<{
    claimA: string;
    claimB: string;
    impact: "low" | "medium" | "critical";
    actionableQuestion: string;
  }>;
  trajectoryPrediction?: TrajectoryPrediction;
  selfModelUpdate?: {
    domain: string;
    success?: boolean;
    failurePatternObserved?: string;
  };
}
```

### Implementation Example (Vercel AI SDK)

```typescript
import { generateText } from "ai";
import { ArbiterFn, ArbiterEvaluationResult } from "cogmemory";

export const createModelArbiter = (model: LanguageModel): ArbiterFn => async (params) => {
  const prompt = buildArbiterPrompt(params);
  const { text } = await generateText({ model, prompt, temperature: 0.1 });
  return parseArbiterResult(text);
};

function buildArbiterPrompt(params: ArbiterFn extends (p: infer P) => any ? P : never): string {
  return `
You are the memory arbiter for a coding agent. Decide what to promote, demote, pin, and what tensions exist.

TURN:
User: ${params.turnText}
Assistant: ${params.assistantReply}

L0 (Pinned): ${params.l0Prompt || "none"}

L1 (Hot Cache - currently in prompt):
${params.l1Summaries.map(s => `- ${s.id}: ${s.bookmark} [${s.domains.join(",")}]`).join("\n") || "empty"}

L2 CANDIDATES (evaluate for promotion):
${params.candidates.map(c => `- ${c.id}: ${c.bookmark} [${c.domains.join(",")}]${c.hasTension ? " ⚠️ TENSION" : ""}`).join("\n") || "empty"}

CONTEXT:
- Recent tools: ${params.recentToolCalls?.map(t => t.name).join(", ") || "none"}
- Recent files: ${params.recentFilePaths?.join(", ") || "none"}
- Git uncommitted: ${params.gitUncommittedFiles?.join(", ") || "none"}

OUTPUT JSON ONLY:
{
  "promotions": [{"memoryId": "...", "signalType": "anticipatory|tension|proprioceptive|recency", "urgency": 0.8}],
  "demotions": [{"memoryId": "...", "reason": "..."}],
  "pins": [{"memoryId": "...", "reason": "..."}],
  "detectedTensions": [{"claimA": "...", "claimB": "...", "impact": "medium", "actionableQuestion": "..."}],
  "trajectoryPrediction": {"predictedDomains": [...], "predictedFiles": [...], "prefetchMemoryIds": [...], "confidence": 0.7},
  "selfModelUpdate": {"domain": "...", "success": true, "failurePatternObserved": "..."}
}
`;
}

function parseArbiterResult(text: string): ArbiterEvaluationResult {
  // Extract JSON from markdown code blocks if present
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("Arbiter returned no JSON");
  const parsed = JSON.parse(jsonMatch[0]);
  // Validate required fields, provide defaults
  return {
    promotions: parsed.promotions ?? [],
    demotions: parsed.demotions ?? [],
    pins: parsed.pins ?? [],
    detectedTensions: parsed.detectedTensions ?? [],
    trajectoryPrediction: parsed.trajectoryPrediction,
    selfModelUpdate: parsed.selfModelUpdate,
  };
}
```

---

## Hybrid Arbiter (Recommended)

Use heuristic first, model only for uncertain candidates:

```typescript
const hybridArbiter: ArbiterFn = async (params) => {
  // 1. Run heuristic (free)
  const heuristic = runHeuristicArbiter(params, params.candidates);
  
  // 2. Find uncertain promotions (low urgency)
  const uncertain = heuristic.promotions.filter(p => p.urgency < 0.7);
  if (uncertain.length === 0) return heuristic;
  
  // 3. Run model on uncertain subset
  const modelParams = { ...params, candidates: params.candidates.filter(c => 
    uncertain.some(u => u.memoryId === c.id)
  )};
  const modelResult = await modelArbiter(modelParams);
  
  // 4. Merge: heuristic promotions (high confidence) + model verdicts
  return mergeArbiterResults(heuristic, modelResult);
};

function mergeArbiterResults(h, m): ArbiterEvaluationResult {
  const highConfPromotions = h.promotions.filter(p => p.urgency >= 0.7);
  return {
    promotions: [...highConfPromotions, ...m.promotions],
    demotions: [...h.demotions, ...m.demotions],
    pins: [...h.pins, ...m.pins],
    detectedTensions: [...h.detectedTensions, ...m.detectedTensions],
    trajectoryPrediction: m.trajectoryPrediction ?? h.trajectoryPrediction,
    selfModelUpdate: m.selfModelUpdate ?? h.selfModelUpdate,
  };
}
```

---

## Trajectory Prediction

**Input signals:**
- Tool calls: `edit` → `test`, `read` → `edit`, `task_ledger` → `task-tracking`, `bash` (test/lint/typecheck) → `validation`
- File paths: directories → domain inference (`src/auth` → `auth`, `migrations` → `db-migration`)
- Git uncommitted: work continues there

**Output:**
```typescript
interface TrajectoryPrediction {
  predictedDomains: string[];
  predictedFiles: string[];
  prefetchMemoryIds: string[];  // L2 memories matching predicted domains/files
  confidence: number;           // 0.0-1.0
}
```

**Prefetch:** Predicted memories promoted to L1 with `signalType: "anticipatory"`.

---

## Signal Types

| Signal | When Emitted | Urgency |
|--------|--------------|---------|
| `anticipatory` | Trajectory prediction matches | 0.5-0.9 |
| `tension` | Related to active contradiction | 0.8-1.0 |
| `proprioceptive` | Weak domain guardrail | 0.7-0.9 |
| `recency` | Referenced in recent turn | 0.6-0.8 |

---

## Configuration

```typescript
const memory = new CognitiveMemory({
  // Heuristic (default)
  arbiter: undefined,
  
  // Or model-backed
  arbiter: modelArbiter,
  
  // Or hybrid
  arbiter: hybridArbiter,
});
```

---

## Debugging

```bash
# Enable debug logging
NAH_MEMORY_DEBUG=1 node your-agent.js

# Sample output:
#   [arbiter] scored=[{"id":"mem-abc","score":0.23}] promotions=2 demotions=1
#   [arbiter] trajectory: domains=testing,validation files=src/auth/* prefetch=3 confidence=0.72
#   [compaction] summarized=45 conventions=2 L3 size=1200
```