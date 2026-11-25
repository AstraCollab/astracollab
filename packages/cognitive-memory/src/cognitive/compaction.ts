/**
 * Memory Compaction - L3 Summarization
 *
 * Compresses the cold archive (L3) by clustering memories by domain
 * and asking a model to synthesize "project convention" summaries.
 * Summaries are stored in L2 with isGuardrail: true, originals are dropped.
 */

import { generateText, type LanguageModel } from "ai";
import { z } from "zod";
import type { MemoryItem, MemoryTier, DomainCapability } from "./types.js";
import { relevanceTokens, overlapScore, estimateTokens } from "./relevance.js";

const CompactionResultSchema = z.object({
  clusters: z.array(z.object({
    domain: z.string(),
    summary: z.string(),
    memoryIds: z.array(z.string()),
    convention: z.boolean(),
  })),
});

export interface CompactionOptions {
  /** Model to use for summarization (e.g., fast/cheap model) */
  model: LanguageModel;
  /** Minimum cluster size to trigger summarization (default: 20) */
  minClusterSize?: number;
  /** Maximum L3 items before auto-compaction (default: 500) */
  autoCompactThreshold?: number;
  /** How often to run auto-compaction in turns (default: 50) */
  autoCompactInterval?: number;
}

export interface CompactionResult {
  summarized: number;
  archived: number;
  conventionsCreated: number;
  clusters: Array<{
    domain: string;
    summary: string;
    memoryIds: string[];
    convention: boolean;
  }>;
}

interface Cluster {
  domain: string;
  items: MemoryItem[];
}

/**
 * Cluster L3 memories by their primary domain.
 * Memories with multiple domains go into each relevant cluster.
 */
export function clusterByDomain(items: MemoryItem[]): Cluster[] {
  const domainMap = new Map<string, MemoryItem[]>();

  for (const item of items) {
    const domains = item.metadata.domains;
    if (domains.length === 0) {
      // Uncategorized memories go to a general cluster
      const general = domainMap.get("general") ?? [];
      general.push(item);
      domainMap.set("general", general);
    } else {
      for (const domain of domains) {
        const cluster = domainMap.get(domain) ?? [];
        cluster.push(item);
        domainMap.set(domain, cluster);
      }
    }
  }

  return Array.from(domainMap.entries()).map(([domain, items]) => ({ domain, items }));
}

/**
 * Select representative memories from a cluster for summarization.
 * Picks the most distinctive/central memories up to a token budget.
 */
function selectRepresentatives(
  cluster: MemoryItem[],
  maxTokens = 8000
): MemoryItem[] {
  if (cluster.length <= 10) return cluster;

  // Score memories by how representative they are (overlap with cluster centroid)
  const allTokens = new Set<string>();
  for (const item of cluster) {
    for (const token of relevanceTokens(item.content)) {
      allTokens.add(token);
    }
  }
  const centroid = allTokens;

  const scored = cluster.map((item) => {
    const itemTokens = relevanceTokens(item.content);
    let overlap = 0;
    for (const token of itemTokens) {
      if (centroid.has(token)) overlap++;
    }
    return { item, score: itemTokens.size > 0 ? overlap / itemTokens.size : 0 };
  });

  scored.sort((a, b) => b.score - a.score);

  const selected: MemoryItem[] = [];
  let tokens = 0;
  for (const { item } of scored) {
    const itemTokens = estimateTokens(item.content);
    if (tokens + itemTokens > maxTokens) break;
    selected.push(item);
    tokens += itemTokens;
  }

  return selected;
}

/**
 * Summarize a cluster of memories into a project convention.
 */
async function summarizeCluster(
  model: LanguageModel,
  domain: string,
  representatives: MemoryItem[]
): Promise<{ summary: string; convention: boolean }> {
  const memoriesText = representatives
    .map((m, i) => `${i + 1}. ${m.content}`)
    .join("\n");

  const prompt = `You are analyzing a cluster of memories from the "${domain}" domain for a coding agent.
These are raw memories accumulated over time. Your task is to synthesize them into a concise project convention.

MEMORIES:
${memoriesText}

INSTRUCTIONS:
1. Identify the core conventions, patterns, or rules that emerge from these memories
2. Write a single concise statement that captures the project convention
3. Determine if this represents a genuine convention (true) or just a collection of facts (false)
4. Be specific - include file paths, naming patterns, tool choices, etc. when mentioned

OUTPUT FORMAT (JSON only):
{
  "summary": "one sentence project convention",
  "convention": true/false
}`;

  try {
    const result = await generateText({
      model,
      prompt,
      maxOutputTokens: 500,
    });

    const parsed = JSON.parse(result.text);
    return {
      summary: parsed.summary?.trim() ?? "",
      convention: parsed.convention === true,
    };
  } catch {
    // Fallback: simple concatenation
    const combined = representatives.map((m) => m.content).join("; ");
    return {
      summary: `${domain}: ${combined.slice(0, 500)}`,
      convention: false,
    };
  }
}

/**
 * Run L3 compaction: cluster by domain, summarize large clusters, store conventions in L2.
 */
export async function compactL3(
  l3Items: MemoryItem[],
  options: CompactionOptions
): Promise<CompactionResult> {
  const {
    model,
    minClusterSize = 20,
    autoCompactThreshold = 500,
    autoCompactInterval = 50,
  } = options;

  const clusters = clusterByDomain(l3Items);
  const result: CompactionResult = {
    summarized: 0,
    archived: 0,
    conventionsCreated: 0,
    clusters: [],
  };

  for (const cluster of clusters) {
    if (cluster.items.length < minClusterSize) continue;

    const representatives = selectRepresentatives(cluster.items);
    const { summary, convention } = await summarizeCluster(model, cluster.domain, representatives);

    if (!summary) continue;

    result.summarized += cluster.items.length;
    result.archived += cluster.items.length;
    if (convention) result.conventionsCreated++;

    result.clusters.push({
      domain: cluster.domain,
      summary,
      memoryIds: cluster.items.map((m) => m.id),
      convention,
    });
  }

  return result;
}

/**
 * Check if auto-compaction should run.
 */
export function shouldAutoCompact(
  l3Size: number,
  turnsProcessed: number,
  options: CompactionOptions
): boolean {
  const { autoCompactThreshold = 500, autoCompactInterval = 50 } = options;
  return l3Size >= autoCompactThreshold && turnsProcessed % autoCompactInterval === 0;
}