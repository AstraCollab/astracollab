# Persistence Reference

## Overview

The in-process engine exposes **snapshots** for persistence. The `onPersist` callback is called after every `postTurnAsync` (non-blocking). You choose the storage backend.

---

## Snapshot Format

```typescript
interface CognitiveMemoryStateSnapshot {
  l0: {
    tensions: KnowledgeTension[];
    selfModel: ProprioceptiveSelfModel;
    activeTaskTrace: string;
  };
  l1: MemoryItem[];
  l2: MemoryItem[];
  l3: MemoryItem[];
  episodic: EpisodicMemory[];
  stats: {
    totalTurnsProcessed: number;
    predictionsHit: number;
    predictionsTotal: number;
    tensionsDetected: number;
  };
}
```

**Serializable JSON** — no circular references, all Maps converted to Arrays.

---

## Storage Strategies

### 1. File-Based (Simple)

```typescript
import { CognitiveMemory } from "cogmemory";
import * as fs from "fs/promises";

const SNAPSHOT_PATH = ".memory/snapshot.json";

const memory = new CognitiveMemory({
  projectId: "my-project",
  agentId: "coding-agent",
  onPersist: async (snap) => {
    await fs.mkdir(".memory", { recursive: true });
    await fs.writeFile(SNAPSHOT_PATH, JSON.stringify(snap));
  },
});

// Load on startup
async function loadMemory() {
  const memory = new CognitiveMemory({ projectId: "my-project", agentId: "coding-agent" });
  try {
    const data = await fs.readFile(SNAPSHOT_PATH, "utf-8");
    memory.loadSnapshot(JSON.parse(data));
  } catch {
    // First run, no snapshot
  }
  return memory;
}
```

**Pros:** Zero deps, human-readable, git-trackable
**Cons:** Single process, no concurrent access, full rewrite each turn

---

### 2. SQLite (Queryable, Concurrent)

```typescript
import Database from "better-sqlite3";
import { CognitiveMemory } from "cogmemory";

const db = new Database(".memory/snapshots.db");
db.exec(`
  CREATE TABLE IF NOT EXISTS snapshots (
    projectId TEXT,
    agentId TEXT,
    data TEXT,
    createdAt INTEGER,
    PRIMARY KEY (projectId, agentId)
  );
  CREATE INDEX IF NOT EXISTS idx_created ON snapshots(createdAt);
`);

const memory = new CognitiveMemory({
  projectId: "my-project",
  agentId: "coding-agent",
  onPersist: async (snap) => {
    db.prepare(`
      INSERT OR REPLACE INTO snapshots (projectId, agentId, data, createdAt)
      VALUES (?, ?, ?, ?)
    `).run(snap.l0.activeTaskTrace, snap.l0.selfModel, JSON.stringify(snap), Date.now());
  },
});

// Load latest
const row = db.prepare(`
  SELECT data FROM snapshots 
  WHERE projectId = ? AND agentId = ? 
  ORDER BY createdAt DESC LIMIT 1
`).get("my-project", "coding-agent");
if (row) memory.loadSnapshot(JSON.parse(row.data));
```

**Pros:** Concurrent reads/writes, queryable history, incremental backup
**Cons:** Extra dependency, binary format

---

### 3. HTTP (Centralized, Multi-Agent)

```typescript
const memory = new CognitiveMemory({
  projectId: "my-project",
  agentId: "coding-agent",
  onPersist: async (snap) => {
    await fetch("https://memory.myorg.com/snapshots", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${TOKEN}` },
      body: JSON.stringify({ projectId: "my-project", agentId: "coding-agent", snapshot: snap }),
    });
  },
});

// Load
const resp = await fetch("https://memory.myorg.com/snapshots/my-project/coding-agent/latest");
if (resp.ok) {
  const { snapshot } = await resp.json();
  memory.loadSnapshot(snapshot);
}
```

**Pros:** Shared across machines/agents, centralized backup, horizontal scaling
**Cons:** Network dependency, latency, auth complexity

---

### 4. Hybrid (Local + Remote)

```typescript
const memory = new CognitiveMemory({
  projectId: "my-project",
  agentId: "coding-agent",
  onPersist: async (snap) => {
    // Local first (fast)
    await fs.writeFile(".memory/snapshot.json", JSON.stringify(snap));
    
    // Remote async (don't await)
    fetch("https://memory.myorg.com/snapshots", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "my-project", agentId: "coding-agent", snapshot: snap }),
    }).catch(() => {});  // Fire and forget
  },
});
```

---

## Service Client Persistence

The **service client** (`Cogmem`) persists on the server. Client only needs to configure the service.

```typescript
const memory = createClient({
  apiKey: process.env.COGMEM_API_KEY,
  baseUrl: "https://memory.myorg.com",
  projectId: "my-project",
  agentId: "coding-agent",
});
// No local persistence needed — service handles it
```

---

## Snapshot Versioning

**Add version field** for forward compatibility:

```typescript
const VERSION = 1;

onPersist: async (snap) => {
  await fs.writeFile(SNAPSHOT_PATH, JSON.stringify({ version: VERSION, ...snap }));
},

loadSnapshot: (data) => {
  const parsed = JSON.parse(data);
  if (parsed.version !== VERSION) {
    console.warn(`Snapshot version mismatch: ${parsed.version} vs ${VERSION}, migrating...`);
    // Handle migration
  }
  memory.loadSnapshot(parsed);
}
```

---

## Backup & Recovery

```bash
# Manual backup
cp .memory/snapshot.json .memory/snapshot.backup.$(date +%s).json

# Restore
cp .memory/snapshot.backup.1234567890.json .memory/snapshot.json
```

**Cron example (daily):**
```bash
0 3 * * * cp /path/to/.memory/snapshot.json /backups/memory/snapshot.$(date +\%Y\%m\%d).json
```

---

## Multi-Agent Isolation

Each agent gets its own snapshot via `projectId` + `agentId`:

```typescript
// Agent A
const memoryA = new CognitiveMemory({ projectId: "proj", agentId: "agent-a", ... });
// Agent B  
const memoryB = new CognitiveMemory({ projectId: "proj", agentId: "agent-b", ... });
// Separate snapshots, separate L0-L3, shared projectId for cross-agent recall
```

**Cross-agent recall** (service client):
```typescript
await memory.recall.search({
  query: "auth pattern",
  includeAllAgents: true,  // Search all agents in project
});
```

---

## Testing Persistence

```typescript
import { CognitiveMemory } from "cogmemory";

async function testPersistence() {
  const memory = new CognitiveMemory({ projectId: "test", agentId: "test" });
  
  // Add some memories
  await memory.addMemory({ id: "1", content: "Test fact", bookmark: "Test", tier: "L1", metadata: {...} }, "L1");
  await memory.postTurnAsync({ userMessage: "test", assistantResponse: "test" });
  
  // Snapshot
  const snap = memory.getSnapshot();
  assert(snap.l1.length > 0);
  
  // New instance, load snapshot
  const memory2 = new CognitiveMemory({ projectId: "test", agentId: "test" });
  memory2.loadSnapshot(snap);
  
  // Verify
  const report = memory2.planInjection({ userMessage: "test" });
  assert(report.text.includes("Test fact"));
}
```