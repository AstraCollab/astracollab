/**
 * Memory Export/Import
 * 
 * Allows exporting and importing cognitive memory snapshots in various formats.
 * Use cases:
 * - Share project conventions across team members
 * - Migrate between machines
 * - Backup/restore memory
 */

import { promises as fs } from "node:fs";
import * as nodePath from "node:path";
import type { MemoryItem, MemoryTier, CognitiveMemoryStateSnapshot } from "not-another-harness";
import { openMemoryStore, MemoryStore } from "./memory-store.js";

export type ExportFormat = "jsonl" | "markdown" | "json";

export interface ExportOptions {
  format: ExportFormat;
  /** Include L3 (cold archive) memories */
  includeL3?: boolean;
  /** Filter by tier */
  tiers?: MemoryTier[];
}

export interface ImportOptions {
  /** Skip memories that already exist (by content match) */
  skipExisting?: boolean;
  /** Target tier for imported memories */
  targetTier?: "L1" | "L2" | "L3";
}

/**
 * Export memory snapshot to a file.
 * 
 * @param memory - The cognitive memory instance (must have getSnapshot)
 * @param filePath - Output file path
 * @param options - Export options
 */
export async function exportMemory(
  memory: { getSnapshot: () => Promise<import("not-another-harness").CognitiveMemoryStateSnapshot> },
  filePath: string,
  options: ExportOptions = { format: "jsonl" }
): Promise<void> {
  const snapshot = await memory.getSnapshot();
  const { format = "jsonl", includeL3 = false, tiers } = options;

  // Filter memories by tier if specified
  const tiersToExport = tiers ?? (includeL3 ? ["L1", "L2", "L3"] : ["L1", "L2"]);
  const memories: MemoryItem[] = [];
  
  for (const tier of tiersToExport) {
    const tierMemories = snapshot[tier as "l1" | "l2" | "l3"] || [];
    memories.push(...tierMemories);
  }

  let content: string;

  switch (format) {
    case "json": {
      content = JSON.stringify(snapshot, null, 2);
      break;
    }
    case "jsonl": {
      const lines = memories.map(m => JSON.stringify(m));
      content = lines.join("\n");
      break;
    }
    case "markdown": {
      const lines = [
        "# Memory Export",
        "",
        `Exported: ${new Date().toISOString()}`,
        `Total memories: ${memories.length}`,
        "",
        "## L1 Hot Cache",
        ...snapshot.l1.map(m => `- ${m.content} (${m.metadata.domains.join(", ") || "no tags"})`),
        "",
        "## L2 Warm Store",
        ...snapshot.l2.map(m => `- ${m.content} (${m.metadata.domains.join(", ") || "no tags"})`),
        "",
        "## L3 Cold Archive",
        ...(snapshot.l3 || []).map(m => `- ${m.content} (${m.metadata.domains.join(", ") || "no tags"})`),
      ];
      content = lines.join("\n");
      break;
    }
    default:
      throw new Error(`Unknown format: ${format}`);
  }

  await fs.writeFile(filePath, content, "utf8");
}

/**
 * Import memories from a file.
 * 
 * @param memory - The cognitive memory instance (must have addMemory)
 * @param filePath - Input file path
 * @param options - Import options
 */
export async function importMemory(
  memory: { 
    addMemory: (item: MemoryItem, tier: MemoryTier) => Promise<void>;
    search: (query: string, limit?: number) => Promise<Array<{ item: MemoryItem; score: number }>>;
  },
  filePath: string,
  options: ImportOptions = {}
): Promise<{ imported: number; skipped: number; errors: string[] }> {
  const { skipExisting = true, targetTier = "L2" } = options;

  const content = await fs.readFile(filePath, "utf8");
  let memories: Array<Record<string, unknown>> = [];

  // Try to parse as JSON first
  try {
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) {
      memories = parsed;
    } else if (parsed.l1 || parsed.l2 || parsed.l3) {
      // Full snapshot format
      const snapshot = parsed as import("not-another-harness").CognitiveMemoryStateSnapshot;
      for (const tier of ["l1", "l2", "l3"] as const) {
        for (const m of snapshot[tier] || []) {
          memories.push({ ...m, tier: tier.toUpperCase() as "L1" | "L2" | "L3" });
        }
      }
    } else if (typeof parsed === "object" && parsed.id && parsed.content) {
      // Single memory object
      memories = [parsed];
    }
  } catch {
    // Try JSONL format (one JSON per line)
    const lines = content.trim().split("\n").filter(l => l.trim());
    for (const line of lines) {
      try {
        memories.push(JSON.parse(line));
      } catch {
        // Skip invalid lines
      }
    }
  }

  if (memories.length === 0) {
    throw new Error("No valid memories found in file");
  }

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const mem of memories) {
    try {
      const tier = (mem.tier as "L1" | "L2" | "L3") || targetTier;
      const content = String(mem.content || "");
      const id = String(mem.id || `mem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
      const domains = Array.isArray((mem as any).metadata?.domains) ? (mem as any).metadata.domains : [];
      const now = Date.now();

      if (skipExisting && content) {
        // Check if similar memory already exists
        const results = await memory.search(content, 5);
        const exists = results.some(({ item }) => 
          item.content.toLowerCase().trim() === content.toLowerCase().trim()
        );
        if (exists) {
          skipped++;
          continue;
        }
      }

      await memory.addMemory({
        id,
        content,
        bookmark: content.slice(0, 80),
        tier: tier as "L1" | "L2" | "L3",
        metadata: {
          domains,
          createdAt: now,
          lastAccessedAt: now,
          accessCount: 0,
          projectId: "default",
          agentId: "default",
        },
        projectId: "default",
        agentId: "default",
      }, tier as "L1" | "L2" | "L3");

      imported++;
    } catch (error) {
      errors.push(`Failed to import memory: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { imported, skipped, errors };
}

/**
 * Export memory to stdout (for piping)
 */
export async function exportMemoryToStdout(
  memory: { getSnapshot: () => Promise<import("not-another-harness").CognitiveMemoryStateSnapshot> },
  options: ExportOptions = { format: "jsonl" }
): Promise<void> {
  const snapshot = await memory.getSnapshot();
  const { format = "jsonl", includeL3 = false, tiers } = options;

  const tiersToExport = tiers ?? (includeL3 ? ["L1", "L2", "L3"] : ["L1", "L2"]);
  const memories: MemoryItem[] = [];

  for (const tier of tiersToExport) {
    const tierKey = tier.toLowerCase() as "l1" | "l2" | "l3";
    const tierMemories = snapshot[tierKey] || [];
    memories.push(...tierMemories);
  }

  let output: string;

  switch (format) {
    case "json": {
      output = JSON.stringify(snapshot, null, 2);
      break;
    }
    case "jsonl": {
      output = memories.map(m => JSON.stringify(m)).join("\n");
      break;
    }
    case "markdown": {
      const lines = [
        "# Memory Export",
        "",
        `Exported: ${new Date().toISOString()}`,
        `Total memories: ${memories.length}`,
        "",
        "## L1 Hot Cache",
        ...snapshot.l1.map(m => `- ${m.content} (${m.metadata.domains.join(", ") || "no tags"})`),
        "",
        "## L2 Warm Store",
        ...snapshot.l2.map(m => `- ${m.content} (${m.metadata.domains.join(", ") || "no tags"})`),
        "",
        "## L3 Cold Archive",
        ...(snapshot.l3 || []).map(m => `- ${m.content} (${m.metadata.domains.join(", ") || "no tags"})`),
      ];
      output = lines.join("\n");
      break;
    }
    default:
      throw new Error(`Unknown format: ${format}`);
  }

  process.stdout.write(output + "\n");
}