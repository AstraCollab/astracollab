#!/usr/bin/env node
/**
 * Migrate from mem0 export to cogmemory.
 * Usage: npx tsx scripts/migrate-mem0.ts --input mem0-export.json --project my-project --agent migrated-agent [--mode local|service]
 */

import { parseArgs } from "node:util";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "../..");

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      input: { type: "string", short: "i" },
      project: { type: "string", short: "p" },
      agent: { type: "string", short: "a" },
      agentType: { type: "string", default: "coding" },
      mode: { type: "string", default: "local" },
      dryRun: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const { input, project, agent, agentType, mode, dryRun } = values;

  if (!input || !project || !agent) {
    console.error("❌ Required: --input, --project, --agent");
    process.exit(1);
  }

  if (!existsSync(input)) {
    console.error(`❌ Input file not found: ${input}`);
    process.exit(1);
  }

  console.log(`📥 Migrating from mem0 export: ${input}`);
  console.log(`   Project: ${project}, Agent: ${agent}, Type: ${agentType}, Mode: ${mode}`);

  const exportData = JSON.parse(readFileSync(input, "utf-8"));
  const memories = exportData.memories ?? exportData; // Support both formats
  
  if (!Array.isArray(memories)) {
    console.error("❌ Export must contain 'memories' array or be an array");
    process.exit(1);
  }

  const facts = memories
    .filter(m => m.memory && typeof m.memory === "string")
    .map(m => m.memory.trim())
    .filter(m => m.length > 0);

  console.log(`📊 Found ${facts.length} memories to migrate`);

  if (dryRun) {
    console.log("\n🔍 Dry run — sample facts:");
    facts.slice(0, 5).forEach((f, i) => console.log(`  ${i+1}. ${f.slice(0, 100)}`));
    if (facts.length > 5) console.log(`  ... and ${facts.length - 5} more`);
    return;
  }

  // Dynamic import to avoid loading unused mode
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
  } else {
    const { CognitiveMemory, createEmbeddingProvider } = await import("cogmemory");
    memory = new CognitiveMemory({
      projectId: project,
      agentId: agent,
      agentType: agentType,
      embeddingProvider: await createEmbeddingProvider({ type: "onnx" }),
    });
  }

  const { seedMemories } = await import("cogmemory");
  
  console.log("🚀 Running seedMemories...");
  const result = await seedMemories(memory, {
    facts,
    projectId: project,
    agentId: agent,
    agentType: agentType,
  });

  console.log("\n✅ Migration complete!");
  console.log(`   Stored:  ${result.stored.length}`);
  console.log(`   Merged:  ${result.merged.length}`);
  console.log(`   Rejected: ${result.rejected.length}`);
  
  if (result.rejected.length > 0) {
    console.log("\n⚠️  Rejected statements:");
    result.rejected.forEach(r => console.log(`   - ${r.content.slice(0, 80)}... (${r.reason})`));
  }
}

main().catch(e => {
  console.error("❌ Migration failed:", e);
  process.exit(1);
});