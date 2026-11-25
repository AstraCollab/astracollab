# Migration Reference

## Overview

Import memories from **mem0**, **Letta MemFS**, and **agentmemory** into cogmemory.

---

## From mem0

### mem0 Export Format
```bash
# Via mem0 CLI
mem0 export --user-id alice --output mem0-export.json
```

```json
{
  "memories": [
    { "id": "mem-abc", "memory": "User prefers dark mode", "metadata": { "user_id": "alice" }, "score": 0.92 }
  ]
}
```

### Migration Script

```bash
npx tsx scripts/migrate-mem0.ts \
  --input mem0-export.json \
  --project my-project \
  --agent migrated-agent \
  --agent-type coding \
  --mode local
```

**What it does:**
1. Reads mem0 export
2. Creates `CognitiveMemory` (local) or `Cogmem` (service)
3. Calls `seedMemories` with extracted facts
4. Reports: stored, merged, rejected counts

```typescript
// scripts/migrate-mem0.ts
import { CognitiveMemory, createClient, seedMemories, createEmbeddingProvider } from "cogmemory";

const memory = mode === "local"
  ? new CognitiveMemory({ projectId, agentId, agentType, embeddingProvider: await createEmbeddingProvider({ type: "onnx" }) })
  : createClient({ apiKey, baseUrl, projectId, agentId, agentType });

const exportData = JSON.parse(await fs.readFile(input, "utf-8"));
const facts = exportData.memories.map(m => m.memory);

const result = await seedMemories(memory, { facts, projectId, agentId, agentType });
console.log(`Stored: ${result.stored.length}, Merged: ${result.merged.length}, Rejected: ${result.rejected.length}`);
```

**Notes:**
- mem0 memories are user-scoped; map `user_id` → `agentId` or keep as `projectId`
- No domain/tags in mem0 export; all imported as general memories
- Run with `--mode service` for multi-agent persistence

---

## From Letta MemFS

### Letta MemFS Structure
```
.letta/memory/
├── memory.json           # Current snapshot
├── blocks/               # Memory blocks (core, user, etc.)
│   ├── core.md
│   └── user.md
└── archival/             # Archived memories
    └── *.md
```

### Migration Script

```bash
npx tsx scripts/migrate-letta.ts \
  --memfs-path .letta/memory \
  --project my-project \
  --agent migrated-agent \
  --mode local
```

**What it does:**
1. Parses `memory.json` (Letta snapshot format)
2. Extracts blocks → L0/L1 memories
3. Extracts archival → L2/L3 memories
4. Loads into `CognitiveMemory` via `loadSnapshot`

```typescript
// scripts/migrate-letta.ts
import { CognitiveMemory, CognitiveMemoryStateSnapshot, MemoryItem, KnowledgeTension, ProprioceptiveSelfModel } from "cogmemory";

function parseLettaMemFS(memfsPath: string): CognitiveMemoryStateSnapshot {
  const memoryJson = JSON.parse(fs.readFileSync(path.join(memfsPath, "memory.json"), "utf-8"));
  
  // Map Letta blocks to cogmemory tiers
  const l0: CognitiveMemoryStateSnapshot["l0"] = {
    tensions: [],
    selfModel: { domains: {}, calibrationFactor: 1.0, activeDomains: [] },
    activeTaskTrace: "",
  };
  
  const l1: MemoryItem[] = [];
  const l2: MemoryItem[] = [];
  const l3: MemoryItem[] = [];
  
  // Core block → L0 (pinned)
  if (memoryJson.blocks?.core) {
    l0.activeTaskTrace = memoryJson.blocks.core;
  }
  
  // User block → L1 (hot)
  if (memoryJson.blocks?.user) {
    l1.push(createMemoryItem(memoryJson.blocks.user, "L1", ["user-profile"]));
  }
  
  // Archival memories → L2/L3
  const archivalDir = path.join(memfsPath, "archival");
  if (fs.existsSync(archivalDir)) {
    for (const file of fs.readdirSync(archivalDir)) {
      const content = fs.readFileSync(path.join(archivalDir, file), "utf-8");
      const tier = Math.random() > 0.5 ? "L2" : "L3";  // Heuristic
      l2.push(createMemoryItem(content, tier, ["archival"]));
    }
  }
  
  return { l0, l1, l2, l3, episodic: [], stats: { totalTurnsProcessed: 0, predictionsHit: 0, predictionsTotal: 0, tensionsDetected: 0 } };
}

function createMemoryItem(content: string, tier: "L1"|"L2"|"L3", domains: string[]): MemoryItem {
  return {
    id: `letta-${Date.now()}-${Math.random().toString(36).slice(2,7)}`,
    content,
    bookmark: content.slice(0, 80),
    tier,
    metadata: { domains, createdAt: Date.now(), lastAccessedAt: Date.now(), accessCount: 0, projectId: "", agentId: "", agentType: "" },
    projectId: "", agentId: "", agentType: "",
  };
}

const memory = new CognitiveMemory({ projectId, agentId, agentType });
const snapshot = parseLettaMemFS(memfsPath);
memory.loadSnapshot(snapshot);
```

---

## From agentmemory

### agentmemory Export
```bash
# Via agentmemory CLI or REST API
curl http://localhost:3111/memories > agentmemory-export.json
```

### Migration Script

```bash
npx tsx scripts/migrate-agentmemory.ts \
  --input agentmemory-export.json \
  --project my-project \
  --agent migrated-agent \
  --mode local
```

**Mapping:**
| agentmemory | cogmemory |
|-------------|-----------|
| observations | EpisodicMemory (steps) |
| memories (semantic) | L2/L3 MemoryItem |
| lessons | L2 with `isGuardrail: true` |
| concepts → domains | `metadata.domains` |

---

## Migration Best Practices

1. **Run in `--mode service`** for production — persists on server
2. **Dry-run first** — add `--dry-run` to preview counts
3. **Preserve domains** — map source tags to `metadata.domains`
4. **Set `agentType`** — enables domain-specific guardrails
5. **Verify after** — run `/memory stats` and `/memory recall "key fact"`

---

## Bidirectional Sync (Advanced)

For ongoing sync between cogmemory and external systems:

```typescript
// Periodic sync from mem0
setInterval(async () => {
  const newMemories = await mem0Client.getAll({ userId: "alice", since: lastSync });
  for (const mem of newMemories) {
    await memory.memories.create({ items: [{ content: mem.memory, domains: mem.metadata.tags ]}});
  }
  lastSync = Date.now();
}, 5 * 60 * 1000);
```

**Note:** cogmemory service has webhooks for reverse sync (TODO).