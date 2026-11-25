/**
 * Cognitive Memory types and contracts for not-another-harness.
 */

export type MemoryTier = "L0" | "L1" | "L2" | "L3" | "episodic" | "team";

export type TensionStatus = "active" | "latent" | "resolved";

export type TensionImpact = "low" | "medium" | "critical";

export type EpisodicStepOutcome = "success" | "failure" | "partial";

export interface EpisodicStep {
  /** What was attempted (tool call, code change, hypothesis, etc.) */
  action: string;
  /** The reasoning behind this step */
  thought?: string;
  /** Outcome of the step */
  outcome: EpisodicStepOutcome;
  /** What was observed (error message, test result, etc.) */
  observation?: string;
  /** Files touched or examined */
  files?: string[];
  /** Timestamp when this step occurred */
  timestamp: number;
  /** Duration in milliseconds (if measurable) */
  durationMs?: number;
}

export interface EpisodicMemory {
  id: string;
  /** Human-readable title/summary of the debugging session */
  title: string;
  /** The problem being debugged */
  problem: string;
  /** Steps taken during debugging */
  steps: EpisodicStep[];
  /** Final resolution if solved */
  resolution?: {
    summary: string;
    rootCause: string;
    fix: string;
  };
  /** Tags for categorization */
  tags: string[];
  /** Project this episode belongs to */
  projectId: string;
  /** Agent that created this episode */
  agentId: string;
  /** Type of agent (e.g., "coding", "research", "support") */
  agentType?: string;
  /** When this episode was started */
  startedAt: number;
  /** When this episode was completed/resolved */
  completedAt?: number;
  /** Whether the problem was resolved */
  resolved: boolean;
  /** Related memories (semantic memory ids) */
  relatedMemoryIds?: string[];
}

export interface KnowledgeTension {
  id: string;
  status: TensionStatus;
  claimA: {
    source: string;
    statement: string;
    timestamp: number;
  };
  claimB: {
    source: string;
    statement: string;
    timestamp: number;
  };
  impact: TensionImpact;
  taskRelevance: number; // 0.0 - 1.0
  actionableQuestion: string;
  resolution?: {
    resolvedAt: number;
    resolvedBy: string;
    pattern: string;
  };
  /** Project this tension belongs to. Required for multi-project isolation. */
  projectId: string;
  /** Agent that detected this tension. Required for multi-agent isolation. */
  agentId: string;
  /** Type of agent (e.g., "coding", "research", "support"). Optional. */
  agentType?: string;
}

export interface DomainCapability {
  reliabilityScore: number; // 0.0 - 1.0 (historical success rate)
  sampleCount: number;
  knownFailurePatterns: string[];
  recommendedStrategies: string[];
}

export interface ProprioceptiveSelfModel {
  /** Map of domain tag (e.g. "auth", "db-migration", "css") to capability stats */
  domains: Record<string, DomainCapability>;
  /** Overall calibration score (1.0 = well-calibrated, <0.7 = overconfident) */
  calibrationFactor: number;
  /** Active domains detected in current work */
  activeDomains: string[];
}

export interface MemoryMetadata {
  domains: string[];
  /** Project this memory belongs to. Required for multi-project isolation. */
  projectId: string;
  /** Agent that created this memory. Required for multi-agent isolation. */
  agentId: string;
  /** Type of agent (e.g., "coding", "research", "support"). Optional. */
  agentType?: string;
  isFailurePattern?: boolean;
  isSuccessfulStrategy?: boolean;
  isGuardrail?: boolean;
  sourceSessionId?: string;
  createdAt: number;
  lastAccessedAt: number;
  accessCount: number;
}

export interface MemoryItem {
  id: string;
  content: string;
  /** Dense 1-2 sentence representation for fast arbiter scanning */
  bookmark: string;
  /**
   * Short label shown in the pre-staged index (Claude Code's `MEMORY.md` pattern:
   * the index is always in context, the body is fetched on demand). Falls back to
   * a truncation of `content` when the extractor did not supply one.
   */
  gist?: string;
  /** Dense embedding vector (empty array if embedding disabled) */
  embedding?: number[];
  tier: MemoryTier;
  metadata: MemoryMetadata;
  /** Project this memory belongs to. Required for multi-project isolation. */
  projectId: string;
  /** Agent that created this memory. Required for multi-agent isolation. */
  agentId: string;
  /** Type of agent (e.g., "coding", "research", "support"). Optional. */
  agentType?: string;
/** Team ID for team-scoped memories. Optional. */
  teamId?: string
  /** Access Control List for team-scoped memories. Optional. */
  acl?: {
    owner: string
    entries: Array<{
      teamId: string
      accessLevel: "read" | "write" | "admin"
      agentIds?: string[]
    }>
    publicRead?: boolean
  }
}

/** Why a memory ended up in the prompt — the thing you tune once you log it. */
/** What to do with a candidate memory once compared against what we hold. */
export type MemoryReconciliation = {
  /**
   * `add` keeps it as a new memory and is the safe default when unsure: an
   * unmerged duplicate costs a row, while a wrong merge corrupts what we believe.
   * `merge` collapses a restatement into the existing entry, keeping whichever
   * carries more information. `replace` supersedes the existing entry. `reject`
   * drops it as not worth storing.
   */
  action: "add" | "merge" | "replace" | "reject";
  /** Content to store when merging or replacing; defaults to the candidate. */
  content?: string;
  /** Why, so a bad merge is diagnosable rather than mysterious. */
  reason?: string;
};


export type MemoryInclusionReason =
  /** Shown in the always-present index as a gist only. */
  | "index"
  /** Unseen identifier in the user's message matched this memory: body included. */
  | "trigger"
  /** Active knowledge tension: body included. */
  | "tension"
  /** Proprioceptive guardrail: body included. */
  | "guardrail";

export interface MemoryInjectionEntry {
  id: string;
  tier: MemoryTier;
  reason: MemoryInclusionReason;
  /** Index line only. */
  gist: string;
  /** Present only when the body was worth the tokens. */
  body?: string;
  /** Rough token cost of what was included. */
  tokens: number;
  /** Project this memory belongs to. */
  projectId: string;
  /** Agent that created this memory. */
  agentId: string;
  /** Type of agent (e.g., "coding", "research", "support"). Optional. */
  agentType?: string;
}

/** What was put in the prompt this turn, and why. */
export interface MemoryInjectionReport {
  text: string;
  entries: MemoryInjectionEntry[];
  totalTokens: number;
  /** True when the total budget forced something out. */
  truncated: boolean;
}

export interface TrajectoryPrediction {
  predictedDomains: string[];
  predictedFiles: string[];
  prefetchMemoryIds: string[];
  confidence: number;
}

export interface HybridScoreResult {
  score: number;
  lexical: number;
  semantic: number;
}

export interface ArbiterEvaluationResult {
  promotions: Array<{
    memoryId: string;
    targetTier: "L1";
    signalType: "anticipatory" | "tension" | "proprioceptive" | "recency";
    urgency: number; // 0.0 - 1.0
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
    impact: TensionImpact;
    actionableQuestion: string;
  }>;
  trajectoryPrediction?: TrajectoryPrediction;
  selfModelUpdate?: {
    domain: string;
    success?: boolean;
    failurePatternObserved?: string;
  };
}

export type ArbiterFn = (params: {
  turnText: string;
  assistantReply: string;
  l0Prompt: string;
  l1Summaries: Array<{ id: string; bookmark: string; domains: string[] }>;
  candidates: Array<{ id: string; bookmark: string; domains: string[]; hasTension?: boolean }>;
  /** Project context for this arbiter evaluation */
  projectId: string;
  /** Agent context for this arbiter evaluation */
  agentId: string;
  /** Agent type context (optional) */
  agentType?: string;
  /** Tool calls made in this turn (for trajectory prediction) */
  recentToolCalls?: Array<{ name: string; input?: Record<string, unknown> }>;
  /** File paths read or written in this turn (for trajectory prediction) */
  recentFilePaths?: string[];
  /** Git status: uncommitted files, for predicting where work continues */
  gitUncommittedFiles?: string[];
}) => Promise<ArbiterEvaluationResult>;

export interface CognitiveMemoryOptions {
  /** Project this cognitive memory instance operates within. Required for multi-project isolation. */
  projectId: string;
  /** Agent identity this cognitive memory instance represents. Required for multi-agent isolation. */
  agentId: string;
  /** Type of agent (e.g., "coding", "research", "support"). Optional. */
  agentType?: string;
  /** Maximum token budget for L0 (default: 2000) */
  maxL0Tokens?: number;
  /** Maximum token budget for L1 hot cache (default: matches maxTotalTokens, 2000) */
  maxL1Tokens?: number;
  /** Maximum token budget for L2 warm store (default: 20000) */
  maxL2Tokens?: number;
  /** Maximum token budget for L3 cold archive (default: 50000) */
  maxL3Tokens?: number;
  /** Ceiling on everything injected into a single prompt (index + bodies). Default 2000. */
  maxTotalTokens?: number;
  /** Custom Arbiter evaluator function (e.g. powered by Jev, Gemini Flash, or local model) */
  arbiter?: ArbiterFn;
  /** Initial self-model */
  initialSelfModel?: Partial<ProprioceptiveSelfModel>;
  /** Auto-extract candidate items from completed turns (default: true) */
  autoExtractMemories?: boolean;
  /**
   * Adjudicate a candidate memory against ones that already exist.
   *
   * Lexical overlap cannot make this call: it peaks on identical strings and
   * bottoms out on the paraphrases that actually add information. Every mature
   * memory system therefore recalls candidates cheaply and then asks a model,
   * explicitly allowing "no match". `remember` is the low-bar candidate
   * recall; `decide` is the precision step.
   */
  reconcile?: (input: {
    /** Every candidate from this turn that resembles something we hold. */
    items: Array<{ candidate: string; remember: string[] }>;
  }) => Promise<MemoryReconciliation[]>;
  /**
   * Model-backed turn extractor. Preferred over the built-in regex, which only
   * recognises "always/never/make sure to/remember to" and therefore never
   * learned ordinary project facts. Return an empty array to learn nothing.
   */
  extract?: (turn: { userMessage: string; assistantResponse: string }) => Promise<{
    memories: Array<{ content: string; domains?: string[] }>;
    tensions?: Array<{
      claimA: string;
      claimB: string;
      impact: "low" | "medium" | "critical";
      actionableQuestion: string;
    }>;
  }>;
  /** Persistence callback to save L2/L3 state */
  onPersist?: (state: CognitiveMemoryStateSnapshot) => Promise<void> | void;
  /** Optional embedding provider for semantic recall. If provided, embeddings are generated for new memories and used in hybrid search scoring. */
  embeddingProvider?: import("./embeddings.js").EmbeddingProvider;
  /** Weight for lexical score in hybrid search (default: 0.7) */
  lexicalWeight?: number;
  /** Weight for semantic score in hybrid search (default: 0.3) */
  semanticWeight?: number;
  /** Compaction/summarization options for L3 archive */
  compaction?: {
    /** Model to use for summarization (required for compaction to work) */
    model?: import("ai").LanguageModel;
    /** Minimum cluster size to trigger summarization (default: 20) */
    minClusterSize?: number;
    /** Maximum L3 items before auto-compaction (default: 500) */
    autoCompactThreshold?: number;
    /** How often to run auto-compaction in turns (default: 50) */
    autoCompactInterval?: number;
  };
  /** Episodic memory options for debugging sessions */
  episodic?: {
    /** Maximum number of episodic memories to retain (default: 1000) */
    maxEpisodes?: number;
    /** Auto-record debugging sessions when task_ledger is active (default: true) */
    autoRecord?: boolean;
    /** Minimum steps to consider a session worth recording (default: 3) */
    minSteps?: number;
  };
}

export interface CognitiveMemoryStateSnapshot {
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
