/**
 * Memory Health Dashboard
 * 
 * Tracks and reports on memory system health metrics:
 * - Hit rate: % of turns where triggered memory was useful
 * - Duplication rate: % of extracted memories merged/rejected
 * - Staleness: % of L1 memories not accessed in 10+ turns
 * - Budget utilization: avg/max tokens per turn
 * - Self-model calibration: reliability vs actual success
 */

import type { SessionMemory } from "./memory-backend.js";
import type { MemoryInjectionLog } from "./memory-injection.js";
import type { CognitiveMemory, DomainCapability, CognitiveMemoryStateSnapshot } from "not-another-harness";

export interface MemoryHealthMetrics {
  /** Hit rate: % of turns where at least one triggered memory was useful (model read it) */
  hitRate: number;
  /** Total turns analyzed */
  totalTurns: number;
  /** Turns where at least one triggered memory had its body included */
  turnsWithBodyInjected: number;
  
  /** Duplication rate: % of extracted memories that were merged/rejected */
  duplicationRate: number;
  /** Total memories extracted */
  totalExtracted: number;
  /** Memories merged (duplicate of existing) */
  mergedCount: number;
  /** Memories rejected (not worth storing) */
  rejectedCount: number;
  
  /** Staleness: % of L1 memories not accessed in 10+ turns */
  stalenessRate: number;
  /** Total L1 memories */
  totalL1Memories: number;
  /** L1 memories not accessed in 10+ turns */
  staleL1Memories: number;
  
  /** Budget utilization */
  avgTokensPerTurn: number;
  maxTokensPerTurn: number;
  totalTokensUsed: number;
  
  /** Self-model calibration */
  calibrationScore: number;
  /** Domain reliability vs actual success rate */
  domainCalibration: Array<{
    domain: string;
    reliability: number;
    actualSuccessRate: number;
    sampleCount: number;
  }>;
}

/**
 * Calculate memory health metrics from available data sources.
 * 
 * @param memory - The cognitive memory instance
 * @param injectionLog - The injection log with turn-by-turn data
 * @returns Computed health metrics
 */
export async function calculateMemoryHealth(
  memory: CognitiveMemory | SessionMemory,
  injectionLog: MemoryInjectionLog | undefined
): Promise<MemoryHealthMetrics> {
  // Get snapshot from memory (only available on CognitiveMemory)
  let snapshot: CognitiveMemoryStateSnapshot | null = null;
  if ("getSnapshot" in memory) {
    const snapshotResult = memory.getSnapshot();
    snapshot = snapshotResult instanceof Promise ? await snapshotResult : snapshotResult;
  }
  
  // Calculate hit rate from injection log
  let hitRate = 0;
  let totalTurns = 0;
  let turnsWithBodyInjected = 0;
  
  if (injectionLog) {
    const entries = injectionLog.entries;
    totalTurns = entries.length;
    turnsWithBodyInjected = entries.filter(turn => 
      turn.items.some(item => item.hasBody)
    ).length;
    hitRate = totalTurns > 0 ? (turnsWithBodyInjected / totalTurns) * 100 : 0;
  }
  
  // Calculate duplication rate from injection log
  let duplicationRate = 0;
  let totalExtracted = 0;
  let mergedCount = 0;
  let rejectedCount = 0;
  
  if (injectionLog) {
    const entries = injectionLog.entries;
    for (const turn of entries) {
      for (const item of turn.items) {
        totalExtracted++;
        if (item.reason === "merge" || item.reason === "reject") {
          if (item.reason === "merge") mergedCount++;
          if (item.reason === "reject") rejectedCount++;
        }
      }
    }
    duplicationRate = totalExtracted > 0 ? ((mergedCount + rejectedCount) / totalExtracted) * 100 : 0;
  }
  
  // Calculate staleness from L1 memories
  let stalenessRate = 0;
  let totalL1Memories = 0;
  let staleL1Memories = 0;
  const now = Date.now();
  const TEN_TURNS_MS = 10 * 60 * 60 * 1000; // Approximate 10 turns in ms (rough estimate)
  
  if (snapshot) {
    const l1Memories = snapshot.l1 || [];
    totalL1Memories = l1Memories.length;
    staleL1Memories = l1Memories.filter((m: { metadata: { lastAccessedAt: number } }) => 
      (now - m.metadata.lastAccessedAt) > TEN_TURNS_MS
    ).length;
    stalenessRate = totalL1Memories > 0 ? (staleL1Memories / totalL1Memories) * 100 : 0;
  }
  
  // Budget utilization from injection log
  let avgTokensPerTurn = 0;
  let maxTokensPerTurn = 0;
  let totalTokensUsed = 0;
  
  if (injectionLog) {
    const summary = injectionLog.summary();
    avgTokensPerTurn = summary.avgTokens;
    maxTokensPerTurn = summary.maxTokens;
    totalTokensUsed = summary.avgTokens * summary.turns;
  }
  
  // Self-model calibration
  let calibrationScore = 1.0;
  const domainCalibration: Array<{
    domain: string;
    reliability: number;
    actualSuccessRate: number;
    sampleCount: number;
  }> = [];
  
  if (snapshot && snapshot.l0 && snapshot.l0.selfModel) {
    const selfModel = snapshot.l0.selfModel;
    calibrationScore = selfModel.calibrationFactor || 1.0;
    
    for (const [domain, capability] of Object.entries(selfModel.domains) as [string, DomainCapability][]) {
      // Actual success rate would need to be tracked separately
      // For now, use the reported reliability as a proxy
      domainCalibration.push({
        domain,
        reliability: capability.reliabilityScore,
        actualSuccessRate: capability.reliabilityScore, // Would need separate tracking
        sampleCount: capability.sampleCount,
      });
    }
  }
  
  return {
    hitRate,
    totalTurns,
    turnsWithBodyInjected,
    duplicationRate,
    totalExtracted,
    mergedCount,
    rejectedCount,
    stalenessRate,
    totalL1Memories,
    staleL1Memories,
    avgTokensPerTurn,
    maxTokensPerTurn,
    totalTokensUsed,
    calibrationScore,
    domainCalibration,
  };
}

/**
 * Format health metrics for display in the terminal.
 */
export function formatHealthMetrics(metrics: MemoryHealthMetrics): string[] {
  const lines: string[] = [];
  
  lines.push("=== Memory Health Dashboard ===\n");
  
  // Hit Rate
  lines.push("Hit Rate");
  lines.push(`  Turns with body injected: ${metrics.turnsWithBodyInjected} / ${metrics.totalTurns} (${metrics.hitRate.toFixed(1)}%)`);
  lines.push("");
  
  // Duplication Rate
  lines.push("Duplication Rate");
  lines.push(`  Total extracted: ${metrics.totalExtracted}`);
  lines.push(`  Merged: ${metrics.mergedCount} | Rejected: ${metrics.rejectedCount}`);
  lines.push(`  Rate: ${metrics.duplicationRate.toFixed(1)}%`);
  lines.push("");
  
  // Staleness
  lines.push("L1 Staleness");
  lines.push(`  Total L1 memories: ${metrics.totalL1Memories}`);
  lines.push(`  Stale (>10 turns): ${metrics.staleL1Memories} (${metrics.stalenessRate.toFixed(1)}%)`);
  lines.push("");
  
  // Budget
  lines.push("Budget Utilization");
  lines.push(`  Avg tokens/turn: ${metrics.avgTokensPerTurn}`);
  lines.push(`  Max tokens/turn: ${metrics.maxTokensPerTurn}`);
  lines.push(`  Total tokens: ${metrics.totalTokensUsed}`);
  lines.push("");
  
  // Self-model
  lines.push("Self-Model Calibration");
  lines.push(`  Calibration factor: ${metrics.calibrationScore.toFixed(2)}`);
  if (metrics.domainCalibration.length > 0) {
    lines.push("  Domain reliability:");
    for (const d of metrics.domainCalibration) {
      lines.push(`    ${d.domain}: ${(d.reliability * 100).toFixed(1)}% (${d.sampleCount} samples)`);
    }
  }
  
  return lines;
}