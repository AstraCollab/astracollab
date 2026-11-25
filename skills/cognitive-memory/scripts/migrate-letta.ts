#!/usr/bin/env node
/**
 * Migrate from Letta MemFS to cogmemory.
 * Usage: npx tsx scripts/migrate-letta.ts --memfs-path .letta/memory --project my-project --agent migrated-agent [--mode local|service]
 */

import { parseArgs } from "node:util";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "../..");

interface CognitiveMemoryStateSnapshot {
  l0: {
    tensions: any[];
    selfModel: any;
    activeTaskTrace: string;
  };
  l1: any[];
  l2: any[];
  l3: any[];
  episodic: any[];
  stats: any;
}

function createMemoryItem(content: string, tier: "L1"|"L2"|"L3", domains: string[], projectId: string, agentId: string, agentType: string) {
  return {
    id: `letta-${Date.now()}-${Math.random().toString(36).slice(2,7)}`,
    content,
    bookmark: content.slice(0, 80),
    tier,
    metadata: { domains, createdAt: Date.now(), lastAccessedAt: Date.now(), accessCount: 0, projectId, agentId, agentType },
    projectId, agentId, agentType,
  };
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      memfsPath: { type: "string", short: "m" },
      project: { type: "string", short: "p" },
      agent: { type: "string", short: "a" },
      agentType: { type: "string", default: "coding" },
      mode: { type: "string", default: "local" },
      dryRun: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const { memfsPath, project, agent, agentType, mode, dryRun } = values;

  if (!memfsPath || !project || !agent) {
    console.error("❌ Required: --memfs-path, --project, --agent");
    process.exit(1);
  }

  if (!existsSync(memfsPath)) {
    console.error(`❌ MemFS path not found: ${memfsPath}`);
    process.exit(1);
  }

  console.log(`📥 Migrating from Letta MemFS: ${memfsPath}`);
  console.log(`   Project: ${project}, Agent: ${agent}, Type: ${agentType}, Mode: ${mode}`);

  // Parse Letta memory.json
  const memoryJsonPath = join(memfsPath, "memory.json");
  if (!existsSync(memoryJsonPath)) {
    console.error(`❌ memory.json not found in ${memfsPath}`);
    process.exit(1);
  }

  const memoryJson = JSON.parse(readFileSync(memoryJsonPath, "utf-8"));

  const snapshot: CognitiveMemoryStateSnapshot = {
    l0: {
      tensions: [],
      selfModel: { domains: {}, calibrationFactor: 1.0, activeDomains: [] },
      activeTaskTrace: "",
    },
    l1: [],
    l2: [],
    l3: [],
    episodic: [],
    stats: { totalTurnsProcessed: 0, predictionsHit: 0, predictionsTotal: 0, tensionsDetected: 0 },
  };

  // Core block → L0 activeTaskTrace
  if (memoryJson.blocks?.core) {
    snapshot.l0.activeTaskTrace = memoryJson.blocks.core;
  }

  // User block → L1
  if (memoryJson.blocks?.user) {
    snapshot.l1.push(createMemoryItem(
      memoryJson.blocks.user, "L1", ["user-profile"], project, agent, agentType
    ));
  }

  // Other blocks → L2
  for (const [name, content] of Object.entries(memoryJson.blocks ?? {})) {
    if (name === "core" || name === "user") continue;
    if (typeof content === "string" && content.trim()) {
      snapshot.l2.push(createMemoryItem(
        content, "L2", [`block:${name}`], project, agent, agentType
      ));
    }
  }

  // Archival memories → L2/L3
  const archivalDir = join(memfsPath, "archival");
  if (existsSync(archivalDir)) {
    for (const file of readdirSync(archivalDir)) {
      const filePath = join(archivalDir, file);
      const content = readFileSync(filePath, "utf-8").trim();
      if (!content) continue;
      // Heuristic: larger files → L2, smaller → L3
      const tier = content.length > 500 ? "L2" : "L3";
      snapshot[tier].push(createMemoryItem(
        content, tier as "L2"|"L3", ["archival"], project, agent, agentType
      ));
    }
  }

  console.log(`📊 Parsed: L0 trace, L1: ${snapshot.l1.length}, L2: ${snapshot.l2.length}, L3: ${snapshot.l3.length}`);

  if (dryRun) {
    console.log("\n🔍 Dry run — sample L1:");
    snapshot.l1.slice(0, 3).forEach((m, i) => console.log(`  ${i+1}. ${m.content.slice(0, 100)}`));
    console.log(`  ... L2: ${snapshot.l2.length} items, L3: ${snapshot.l3.length} items`);
    return;
  }

  // Load into cogmemory
  let memory: any;
  if (mode === "service") {
    const { createClient } = await import("cogmemory");
    memory = createClient({
      apiKey: process.env.COGMEM_API_KEY,
      baseUrl: process.env.COGMEM_BASE_URL,
      projectId: project,
      agentId: agent,
      agentType: agentType,
    });
    // Service client doesn't have loadSnapshot, use seedMemories
    const allFacts = [
      ...snapshot.l1.map(m => m.content),
      ...snapshot.l2.map(m => m.content),
      ...snapshot.l3.map(m => m.content),
    ];
    const { seedMemories } = await import("cogmemory");
    const result = await seedMemories(memory, {
      facts: allFacts,
      projectId: project,
      agentId: agent,
      agentType: agentType,
    });
    console.log("\n✅ Migration complete (via seedMemories)!");
    console.log(`   Stored: ${result.stored.length}, Merged: ${result.merged.length}, Rejected: ${result.rejected.length}`);
  } else {
    const { CognitiveMemory } = await import("cogmemory");
    memory = new CognitiveMemory({
      projectId: project,
      agentId: agent,
      agentType: agentType,
    });
    memory.loadSnapshot(snapshot);
    console.log("\n✅ Migration complete (snapshot loaded)!");
    console.log(`   L1: ${memory.l1HotCache?.size ?? snapshot.l1.length} items`);
    console.log(`   L2: ${memory.l2WarmStore?.size ?? snapshot.l2.length} items`);
    console.log(`   L3: ${memory.l3ColdArchive?.size ?? snapshot.l3.length} items`);
  }
}

main().catch(e => {
  console.error("❌ Migration failed:", e);
  process.exit(1);
});