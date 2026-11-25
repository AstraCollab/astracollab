/**
 * Procedural Memory: Workflow Pattern Detection
 * 
 * Watches for repeated tool sequences and suggests creating workflows
 * when the same sequence is executed multiple times.
 */

import type { SessionState } from "./session.js";
import type { HarnessEvent } from "not-another-harness";

export interface ToolStep {
  name: string;
  input?: Record<string, unknown>;
  timestamp: number;
}

export interface DetectedPattern {
  /** The sequence of tool names that was repeated */
  sequence: string[];
  /** How many times this sequence was observed */
  count: number;
  /** The turns when this sequence was observed */
  turns: number[];
  /** Confidence score (0-1) */
  confidence: number;
  /** Suggested workflow name */
  suggestedName: string;
}

const MIN_SEQUENCE_LENGTH = 2;
const MIN_OCCURRENCES = 3;
const MAX_PATTERN_LENGTH = 6;
const CONFIDENCE_THRESHOLD = 0.7;

/**
 * Normalizes a tool name for pattern matching
 * (e.g., "run-typecheck" and "typecheck" both normalize to "typecheck")
 */
function normalizeToolName(name: string): string {
  return name.replace(/^(run-|execute-)/, "").toLowerCase();
}

/**
 * Extracts a meaningful name from a tool sequence
 */
function generateWorkflowName(sequence: string[]): string {
  const name = sequence.map(normalizeToolName).join("-");
  return name.length > 50 ? name.slice(0, 50) : name;
}

/**
 * Finds repeated subsequences in a list of tool calls
 * Returns patterns that occur at least MIN_OCCURRENCES times
 */
export function findRepeatedPatterns(
  toolHistory: ToolStep[],
  minOccurrences = MIN_OCCURRENCES,
  maxPatternLength = MAX_PATTERN_LENGTH,
  minSequenceLength = MIN_SEQUENCE_LENGTH
): DetectedPattern[] {
  if (toolHistory.length < minSequenceLength * minOccurrences) return [];

  const toolNames = toolHistory.map(step => normalizeToolName(step.name));
  const patterns: Map<string, { count: number; turns: number[]; sequences: string[][] }> = new Map();

  // Sliding window to find all subsequences
  for (let len = minSequenceLength; len <= maxPatternLength; len++) {
    for (let i = 0; i <= toolNames.length - len; i++) {
      const subsequence = toolNames.slice(i, i + len);
      const key = subsequence.join("|");
      
      const existing = patterns.get(key);
      if (existing) {
        existing.count++;
        existing.turns.push(i);
        existing.sequences.push(subsequence);
      } else {
        patterns.set(key, { count: 1, turns: [i], sequences: [subsequence] });
      }
    }
  }

  // Filter by minimum occurrences and calculate confidence
  const patterns_list: DetectedPattern[] = [];
  for (const [key, data] of patterns) {
    if (data.count >= minOccurrences) {
      // Calculate confidence based on regularity
      const intervals = data.turns.slice(1).map((t, i) => {
      const prev = data.turns[i];
      return prev !== undefined ? t - prev : 0;
    }).filter((v): v is number => v !== undefined);
      const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      const intervalVariance = intervals.reduce((sum, interval) => sum + Math.pow(interval - avgInterval, 2), 0) / intervals.length;
      const consistency = 1 - Math.min(intervalVariance / (avgInterval + 1), 1);
      
      // Higher confidence for more regular patterns
      const confidence = Math.min(0.9, 0.5 + consistency * 0.4);
      
      if (confidence >= CONFIDENCE_THRESHOLD) {
        const sequence = key.split("|");
        patterns_list.push({
          sequence,
          count: data.count,
          turns: data.turns,
          confidence,
          suggestedName: generateWorkflowName(sequence),
        });
      }
    }
  }

  // Sort by confidence and count
  return patterns_list.sort((a, b) => b.confidence - a.confidence || b.count - a.count);
}

/**
 * Formats a detected pattern as a human-readable suggestion
 */
export function formatPatternSuggestion(pattern: DetectedPattern): string {
  const steps = pattern.sequence.map(s => `\`${s}\``).join(" → ");
  return `You've run ${steps} ${pattern.count} times. Save as workflow \`${pattern.suggestedName}\`?`;
}

/**
 * Tracks tool sequences per session and detects workflow candidates
 */
export class ProceduralMemory {
  private toolHistory: ToolStep[] = [];
  private detectedPatterns: Map<string, DetectedPattern> = new Map();
  private lastSuggestionTurn = -1;
  private suggestionCooldown = 5; // Don't suggest more than once every 5 turns

  /**
   * Records a tool call for pattern detection
   */
  recordToolCall(step: ToolStep): void {
    this.toolHistory.push(step);
    // Keep history manageable
    if (this.toolHistory.length > 100) {
      this.toolHistory = this.toolHistory.slice(-50);
    }
  }

  /**
   * Checks for new patterns and returns any new suggestions
   */
  checkForSuggestions(currentTurn: number): string[] {
    // Cooldown to avoid spamming
    if (currentTurn - this.lastSuggestionTurn < this.suggestionCooldown) {
      return [];
    }

    const patterns = findRepeatedPatterns(this.toolHistory);
    const suggestions: string[] = [];

    for (const pattern of patterns) {
      const key = pattern.sequence.join("|");
      const existing = this.detectedPatterns.get(key);
      
      // Only suggest if this is a new pattern or significantly more frequent
      if (!existing || pattern.count > existing.count + 1) {
        this.detectedPatterns.set(key, pattern);
        this.lastSuggestionTurn = currentTurn;
        suggestions.push(formatPatternSuggestion(pattern));
      }
    }

    return suggestions;
  }

  /**
   * Gets all detected patterns
   */
  getPatterns(): DetectedPattern[] {
    return Array.from(this.detectedPatterns.values());
  }

  /**
   * Resets the procedural memory
   */
  reset(): void {
    this.toolHistory = [];
    this.detectedPatterns.clear();
    this.lastSuggestionTurn = -1;
  }
}

export const proceduralMemory = new ProceduralMemory();