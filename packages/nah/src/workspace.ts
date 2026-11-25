/**
 * Where the workspace begins.
 *
 * ## Why this is not just `cwd`
 *
 * `cwd` is where the user happened to be when they started the agent. In a
 * monorepo that is usually one package, and the unit of work is usually the
 * repository. Two measured runs of "explain this codebase" from
 * `packages/nah` both spent a step discovering the fence — one calling
 * `read ../../packages/not-another-harness/README.md` and getting
 *
 *     path escapes workspace root: ../../packages/not-another-harness/README.md
 *
 * then spending several more steps shelling out to `cd ../..` to work around it.
 * The agent was not doing anything wrong; it was told it was somewhere it was
 * not. A workspace rooted at the repository makes the sibling package reachable
 * by its real path (`packages/not-another-harness/...`) instead.
 *
 * ## Why `bash` is not restricted the same way
 *
 * It is tempting to close the inconsistency by blocking escapes in `bash` too.
 * That would be worse than the inconsistency, in both directions:
 *
 * - It cannot be done reliably. `cd ..`, `$(...)`, absolute paths, `git -C`,
 *   symlinks and `python -c "open(...)"` all defeat string matching, so a
 *   denylist is simultaneously leaky and useless.
 * - It would break legitimate work. `pnpm --filter`, `git -C ../sibling` and
 *   building across packages are ordinary in exactly the monorepos this harness
 *   runs in — the logs above are full of them.
 *
 * Real isolation is an OS-level problem (namespaces, seccomp, a container), not
 * a path check, and it would be a different project. So `bash` keeps its
 * unrestricted reach, `read`/`write` keep the check they can actually perform,
 * and the rest of this module's job is to make the boundary *known* rather than
 * something the agent has to trip over.
 */
import { execFile, execFileSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import * as nodePath from "node:path";

const execFileAsync = promisify(execFile);

/** Git's own answer to "where does the repository begin". */
const repoRoot = async (cwd: string): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    });
    const top = stdout.trim();
    return top.length > 0 ? nodePath.resolve(top) : null;
  } catch {
    // Not a repository, git unavailable, or no permission. All ordinary — the
    // cwd is then the right answer, not an error.
    return null;
  }
};

/** The real path, falling back to the input when it cannot be resolved. */
const realOrSelf = async (path: string): Promise<string> => {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
};

/**
 * The directory the workspace tools are confined to.
 *
 * Resolution order:
 *  1. `NAH_WORKSPACE_ROOT`, for deliberately working inside a subtree.
 *  2. The enclosing Git repository, so a monorepo package is not a pen.
 *  3. `cwd`, when there is no repository.
 *
 * The containment check compares **real paths on both sides**, which is not a
 * detail. Git resolves symlinks before reporting its toplevel, so on macOS a cwd
 * reached through `/var` (as every temp and cache path is) comes back as
 * `/private/var` and a naive string comparison says "not inside the repo" — the
 * feature then silently does nothing on exactly the paths most likely to need it.
 */
export const resolveWorkspaceRoot = async (
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> => {
  const override = env.NAH_WORKSPACE_ROOT?.trim();
  if (override) return nodePath.resolve(override);
  const top = await repoRoot(cwd);
  if (!top) return nodePath.resolve(cwd);
  const resolved = nodePath.resolve(cwd);
  const [realCwd, realTop] = await Promise.all([realOrSelf(resolved), realOrSelf(top)]);
  const inside = realCwd === realTop || realCwd.startsWith(realTop + nodePath.sep);
  return inside ? top : resolved;
};

/**
 * One line telling the model where the workspace starts and what that means.
 *
 * Worth its place in the prompt: an agent that knows the root up front spends no
 * step discovering it, and an agent that hits the boundary already knows what
 * happened. The `bash` note matters because `bash` is *not* fenced — a model
 * told "everything is confined here" would wrongly conclude that `cd ..` fails.
 */
export const describeWorkspaceBoundary = (root: string, cwdLabel: string): string => {
  const same = root === nodePath.resolve(cwdLabel);
  const where = same ? `The workspace root is your working directory (${root}).` : `The workspace root is ${root}.`;
  return [
    where,
    "The read, write, edit, list and glob tools refuse paths outside it.",
    "bash is not fenced to it and can reach anywhere the user can — use bash when you genuinely need to, but prefer the file tools inside the workspace.",
  ].join(" ");
};

/**
 * Discover sibling projects under the same git root that have their own memory databases.
 * A "project" is a directory that has a memory database (~/.nah/memory/<hash>.sqlite)
 * or a package.json (npm package).
 * Returns a map of projectId -> project path for auto-registration as peers.
 */
export const discoverSiblingProjects = async (cwd: string): Promise<Map<string, string>> => {
  const peers = new Map<string, string>();
  const root = await resolveWorkspaceRoot(cwd);
  
  try {
    // Read immediate children of the workspace root
    const children = await fs.readdir(root, { withFileTypes: true });
    
    for (const child of children) {
      if (!child.isDirectory()) continue;
      if (child.name.startsWith(".") || child.name === "node_modules") continue;
      
      const childPath = nodePath.join(root, child.name);
      
      // Check if this directory has a memory database (meaning it was used with nah before)
      const { memoryDbPath, hasStoredMemory } = await import("./memory-store.js");
      const dbPath = memoryDbPath(childPath);
      if (await hasStoredMemory(childPath)) {
        // Generate the same projectId that would be used for this directory
        const { createHash } = await import("node:crypto");
        const projectId = `proj-${createHash("sha1").update(nodePath.resolve(childPath)).digest("hex").slice(0, 12)}`;
        peers.set(projectId, childPath);
      }
      // Also check for package.json as a fallback indicator of a project
      else {
        if (await fs.stat(nodePath.join(childPath, "package.json")).then(() => true).catch(() => false)) {
          const { createHash } = await import("node:crypto");
          const projectId = `proj-${createHash("sha1").update(nodePath.resolve(childPath)).digest("hex").slice(0, 12)}`;
          peers.set(projectId, childPath);
        }
      }
    }
  } catch {
    // Ignore errors - no peers is fine
  }
  
  return peers;
};

/**
 * Synchronous version of discoverSiblingProjects for use during localMemory construction.
 * Uses synchronous file operations to avoid async initialization.
 * Returns a map of projectId\0agentId -> SessionMemory that only implements search.
 */
export const discoverSiblingProjectsSync = (cwd: string): Map<string, import("./memory-backend.js").SessionMemory> => {
  const peers = new Map<string, import("./memory-backend.js").SessionMemory>();
  const { memoryDbPath, hasStoredMemory, openMemoryStore } = require("./memory-store.js");
  const { createHash } = require("node:crypto");
  const { readdirSync, existsSync } = require("node:fs");
  const { resolve, join } = require("node:path");
  
  // Find workspace root synchronously
  let root: string;
  try {
    // Try to get git root synchronously
    const stdout = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    });
    const top = stdout.trim();
    root = top.length > 0 ? resolve(top) : resolve(cwd);
  } catch {
    root = resolve(cwd);
  }
  
  try {
    // Read immediate children of the workspace root
    const children = readdirSync(root, { withFileTypes: true });
    
    for (const child of children) {
      if (!child.isDirectory()) continue;
      if (child.name.startsWith(".") || child.name === "node_modules") continue;
      
      const childPath = join(root, child.name);
      
      // Check if this directory has a memory database
      const dbPath = memoryDbPath(childPath);
      if (hasStoredMemory(childPath)) {
        // Generate the same projectId that would be used for this directory
        const projectId = `proj-${createHash("sha1").update(resolve(childPath)).digest("hex").slice(0, 12)}`;
        const agentId = "default";
        
        // Open the memory store for this peer and create a minimal SessionMemory
        // that delegates search to the peer's database
        const peerStore = openMemoryStore(childPath);
        
        // Create a lazy peer that loads the peer's CognitiveMemory on first search
        let peerMemory: import("not-another-harness").CognitiveMemory | null = null;
        let peerLoadError: Error | null = null;
        
        const ensurePeerLoaded = async (): Promise<import("not-another-harness").CognitiveMemory | null> => {
          if (peerMemory) return peerMemory;
          if (peerLoadError) return null;
          try {
            const { CognitiveMemory } = await import("not-another-harness");
            peerMemory = new CognitiveMemory({ projectId, agentId });
            peerMemory.loadSnapshot(peerStore.load()!);
            return peerMemory;
          } catch (e) {
            peerLoadError = e instanceof Error ? e : new Error(String(e));
            return null;
          }
        };
        
        const peer: import("./memory-backend.js").SessionMemory = {
          backend: "local",
          location: dbPath,
          get degraded() { return peerLoadError?.message ?? null; },
          
          async planInjection() {
            return { text: "", entries: [], totalTokens: 0, truncated: false };
          },
          
          async search(query, limit) {
            try {
              const mem = await ensurePeerLoaded();
              if (!mem) return [];
              return limit === undefined ? mem.search(query) : mem.search(query, limit);
            } catch {
              return [];
            }
          },
          
          async searchProject({ projectId: pid, agentId, teamId, query, limit }) {
            // Peer doesn't support cross-project search
            return [];
          },
          
          async postTurnAsync() {
            // Peer doesn't process turns
          },
          
          async describe() {
            try {
              const mem = await ensurePeerLoaded();
              if (!mem) {
                return {
                  backend: "local",
                  location: dbPath,
                  turnsProcessed: 0,
                  counts: { L1: 0, L2: 0, L3: 0 },
                  held: [],
                  heldNote: "peer memory (not loaded)",
                  activeTensions: [],
                  domains: [],
                  degraded: peerLoadError?.message ?? null,
                };
              }
              const snapshot = mem.getSnapshot();
              return {
                backend: "local",
                location: dbPath,
                turnsProcessed: snapshot.stats.totalTurnsProcessed,
                counts: { L1: snapshot.l1.length, L2: snapshot.l2.length, L3: snapshot.l3.length },
                held: snapshot.l1.map((item) => ({ content: item.content, domains: item.metadata.domains })),
                heldNote: "peer memory",
                activeTensions: snapshot.l0.tensions
                  .filter((tension) => tension.status === "active")
                  .map((tension) => ({
                    id: tension.id,
                    impact: tension.impact,
                    claimA: { source: tension.claimA.source, statement: tension.claimA.statement },
                    claimB: { source: tension.claimB.source, statement: tension.claimB.statement },
                    actionableQuestion: tension.actionableQuestion,
                  })),
                domains: Object.entries(snapshot.l0.selfModel.domains).map(([domain, capability]) => ({
                  domain,
                  reliability: capability.reliabilityScore,
                  samples: capability.sampleCount,
                })),
                degraded: null,
              };
            } catch {
              return {
                backend: "local",
                location: dbPath,
                turnsProcessed: 0,
                counts: { L1: 0, L2: 0, L3: 0 },
                held: [],
                heldNote: "peer memory (error)",
                activeTensions: [],
                domains: [],
                degraded: "failed to load peer",
              };
            }
          },
          
          async remember() {
            return { stored: [], merged: false };
          },
          
          async forget() {
            return false;
          },
          
          async resolveTension() {
            return false;
          },
          
          async compactL3() {
            // Peer doesn't support compaction
            return null;
          },
          
          async getMemoryBodies(ids) {
            try {
              const mem = await ensurePeerLoaded();
              if (!mem) return new Map();
              return mem.getMemoryBodies(ids);
            } catch {
              return new Map();
            }
          },

          async addMemory(item, tier) {
            try {
              const mem = await ensurePeerLoaded();
              if (!mem) return;
              await mem.addMemory(item, tier);
            } catch {
              // Ignore errors for peer memory
            }
          },

          async getSnapshot() {
            try {
              const mem = await ensurePeerLoaded();
              if (!mem) {
                return {
                  l0: { tensions: [], selfModel: { domains: {}, calibrationFactor: 1, activeDomains: [] }, activeTaskTrace: "" },
                  l1: [],
                  l2: [],
                  l3: [],
                  episodic: [],
                  stats: { totalTurnsProcessed: 0, predictionsHit: 0, predictionsTotal: 0, tensionsDetected: 0 },
                };
              }
              return mem.getSnapshot();
            } catch {
              return {
                l0: { tensions: [], selfModel: { domains: {}, calibrationFactor: 1, activeDomains: [] }, activeTaskTrace: "" },
                l1: [],
                l2: [],
                l3: [],
                episodic: [],
                stats: { totalTurnsProcessed: 0, predictionsHit: 0, predictionsTotal: 0, tensionsDetected: 0 },
              };
            }
          },
        };
        
        peers.set(`${projectId}\0${agentId}`, peer);
      }
    }
  } catch {
    // Ignore errors - no peers is fine
  }
  
  return peers;
};