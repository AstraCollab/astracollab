#!/usr/bin/env node
/**
 * Benchmark cognitive-memory against LoCoMo / LongMemEval.
 * Usage: npx tsx scripts/benchmark.ts --suite locomo --mode local
 */

import { parseArgs } from "node:util";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "../..");

interface BenchmarkCase {
  id: string;
  question: string;
  answer: string;
  context?: string;
}

async function loadDataset(suite: string): Promise<BenchmarkCase[]> {
  // In practice, download from LoCoMo/LongMemEval repos
  // For now, return synthetic cases
  if (suite === "locomo") {
    return [
      { id: "locomo-1", question: "What is Alice's favorite color?", answer: "Blue", context: "Alice said her favorite color is blue." },
      { id: "locomo-2", question: "When did Bob move to Seattle?", answer: "2020", context: "Bob moved to Seattle in 2020 for a new job." },
      // ... more cases
    ];
  }
  if (suite === "longmemeval") {
    return [
      { id: "lme-1", question: "What project did the user work on in March?", answer: "Website redesign", context: "In March, the user worked on the website redesign project." },
      // ... more cases
    ];
  }
  throw new Error(`Unknown suite: ${suite}`);
}

async function runBenchmark(suite: string, mode: string) {
  console.log(`🏁 Running ${suite} benchmark (mode: ${mode})...`);
  
  const cases = await loadDataset(suite);
  console.log(`📊 Loaded ${cases.length} test cases`);

  // Initialize memory
  let memory: any;
  if (mode === "service") {
    const { createClient } = await import("cogmemory");
    memory = createClient({
      apiKey: process.env.COGMEM_API_KEY,
      baseUrl: process.env.COGMEM_BASE_URL,
      projectId: "benchmark",
      agentId: "benchmark-agent",
      agentType: "coding",
    });
  } else {
    const { CognitiveMemory, createEmbeddingProvider } = await import("cogmemory");
    memory = new CognitiveMemory({
      projectId: "benchmark",
      agentId: "benchmark-agent",
      agentType: "coding",
      embeddingProvider: await createEmbeddingProvider({ type: "onnx" }),
    });
  }

  // Seed context
  for (const c of cases) {
    if (c.context) {
      if (mode === "service") {
        const { seedMemories } = await import("cogmemory");
        await seedMemories(memory, { facts: [c.context], projectId: "benchmark", agentId: "benchmark-agent" });
      } else {
        await memory.addMemory({
          id: `ctx-${c.id}`,
          content: c.context,
          bookmark: c.context.slice(0, 80),
          tier: "L1",
          metadata: { domains: ["benchmark"], createdAt: Date.now(), lastAccessedAt: Date.now(), accessCount: 0, projectId: "benchmark", agentId: "benchmark-agent", agentType: "coding" },
        }, "L1");
      }
    }
  }

  // Run queries
  let correct = 0;
  let total = 0;
  const results: any[] = [];

  for (const c of cases) {
    let retrieved = "";
    if (mode === "service") {
      const { recallOrExplain } = await import("cogmemory");
      retrieved = await recallOrExplain(memory, c.question, { limit: 3 });
    } else {
      const hits = memory.search(c.question, 3);
      retrieved = hits.map(h => h.item.content).join("\n");
    }

    // Simple exact match (in practice, use LLM judge)
    const isCorrect = retrieved.toLowerCase().includes(c.answer.toLowerCase());
    if (isCorrect) correct++;
    total++;

    results.push({ id: c.id, question: c.question, expected: c.answer, retrieved, correct: isCorrect });
    console.log(`  ${isCorrect ? "✅" : "❌"} ${c.id}: ${c.question.slice(0, 60)}...`);
  }

  const accuracy = (correct / total * 100).toFixed(1);
  console.log(`\n📈 Results: ${correct}/${total} = ${accuracy}%`);

  // Save detailed results
  const outputPath = resolve(PROJECT_ROOT, `benchmark-${suite}-${mode}-${Date.now()}.json`);
  writeFileSync(outputPath, JSON.stringify({ suite, mode, accuracy, total, correct, results }, null, 2));
  console.log(`💾 Results saved to ${outputPath}`);
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      suite: { type: "string", short: "s", default: "locomo" },
      mode: { type: "string", short: "m", default: "local" },
    },
    allowPositionals: true,
  });

  await runBenchmark(values.suite, values.mode);
}

main().catch(e => {
  console.error("❌ Benchmark failed:", e);
  process.exit(1);
});