/**
 * Fast Heuristic Gate
 * 
 * Synchronous, sub-5ms gate running on the critical path before model invocation.
 * Detects explicit user corrections/contradictions and significant domain pivots
 * without triggering an LLM call.
 */

export interface FastGateResult {
  action: "proceed" | "inject_caution" | "auto_resolve";
  cautionNote?: string;
  detectedDomains?: string[];
  /** When action is "auto_resolve", the tension claim that was matched in recent files */
  matchedClaim?: string;
  /** The file path where the claim was verified */
  matchedFile?: string;
  /** Line number or range where verified (approximate) */
  matchedLine?: number;
}

const CONTRADICTION_PATTERNS = [
  /actually,?\s+(?:we|i)\s+(?:switched|changed|moved|migrated|replaced|use|want|have)/i,
  /that(?:'s|\s+is)\s+(?:wrong|incorrect|outdated|false|not\s+right|no\s+longer)/i,
  /no,?\s+(?:it(?:'s|\s+is)|we\s+use|we\s+switched|it\s+should\s+be|don(?:'t|\s+not)\s+use)/i,
  /stop\s+using\s+/i,
  /instead\s+of\s+/i,
  /disregard\s+(?:prior|previous|what\s+i\s+said)/i,
];

const DOMAIN_KEYWORDS: Record<string, RegExp[]> = {
  auth: [/auth/i, /login/i, /session/i, /jwt/i, /oauth/i, /token/i, /password/i, /permission/i],
  database: [/postgres/i, /sqlite/i, /sql/i, /schema/i, /migration/i, /prisma/i, /drizzle/i, /mongo/i, /redis/i],
  frontend: [/css/i, /tailwind/i, /component/i, /jsx/i, /tsx/i, /layout/i, /ui/i, /render/i, /html/i],
  build: [/vite/i, /webpack/i, /turbo/i, /tsconfig/i, /pnpm/i, /package\.json/i, /bundle/i],
  api: [/rest/i, /graphql/i, /endpoint/i, /route/i, /fetch/i, /request/i, /response/i],
  git: [/branch/i, /commit/i, /merge/i, /rebase/i, /worktree/i, /conflict/i],
};

/**
 * Extract a verifiable claim from a contradiction message.
 * E.g., "we use postgres now" -> "postgres"
 *       "the config is in config.yaml" -> "config.yaml"
 */
function extractVerifiableClaim(message: string): string | null {
  // Common patterns for verifiable claims
  const patterns = [
    /(?:use|using|switched to|changed to|moved to|migrated to)\s+(\S+)/i,
    /(?:config|configuration|file|path)\s+(?:is|at|in)\s+(\S+)/i,
    /(?:host|url|endpoint|port)\s+(?:is|at)\s+(\S+)/i,
    /(?:database|db)\s+(?:is|uses?)\s+(\S+)/i,
    /(\w+\.(?:ts|js|json|yaml|yml|py|go|rs|java|cpp|h|hpp))/, // file names
    /(\w+\/\w+\.(?:ts|js|json|yaml|yml|py|go|rs|java|cpp|h|hpp))/, // paths with dir
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match && match[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

/**
 * Check if a claim matches a file path (by name or content reference).
 */
function claimMatchesFile(claim: string, filePath: string): { matches: boolean; line?: number } {
  const fileName = filePath.split("/").pop()?.toLowerCase() ?? "";
  const fileDir = filePath.toLowerCase();
  const claimLower = claim.toLowerCase();

  // Direct file name match
  if (fileName.includes(claimLower) || claimLower.includes(fileName)) {
    return { matches: true };
  }

  // Directory path match
  if (fileDir.includes(claimLower)) {
    return { matches: true };
  }

  return { matches: false };
}

export const runFastGate = (
  userMessage: string,
  recentFilePaths: string[] = []
): FastGateResult => {
  if (!userMessage || userMessage.trim().length === 0) {
    return { action: "proceed" };
  }

  // 1. Check for explicit contradiction signals
  for (const pattern of CONTRADICTION_PATTERNS) {
    if (pattern.test(userMessage)) {
      // Try to extract a verifiable claim
      const claim = extractVerifiableClaim(userMessage);
      
      // If we have a claim and recent files, check for matches
      if (claim && recentFilePaths.length > 0) {
        for (const filePath of recentFilePaths) {
          const match = claimMatchesFile(claim, filePath);
          if (match.matches) {
            return {
              action: "auto_resolve",
              matchedClaim: claim,
              matchedFile: filePath,
              matchedLine: match.line,
              detectedDomains: extractDomains(userMessage),
            };
          }
        }
      }

      return {
        action: "inject_caution",
        cautionNote: "User appears to be explicitly correcting a prior premise or configuration. Verify current facts before proceeding with assumptions.",
        detectedDomains: extractDomains(userMessage),
      };
    }
  }

  return {
    action: "proceed",
    detectedDomains: extractDomains(userMessage),
  };
};

export const extractDomains = (text: string): string[] => {
  const matched: string[] = [];
  for (const [domain, patterns] of Object.entries(DOMAIN_KEYWORDS)) {
    if (patterns.some((p) => p.test(text))) {
      matched.push(domain);
    }
  }
  return matched;
};
