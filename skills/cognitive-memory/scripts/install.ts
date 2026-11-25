#!/usr/bin/env node
/**
 * Install script for cognitive-memory skill.
 * Verifies peer dependencies and installs cogmemory package.
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const PEER_DEPS = [
  { name: "ai", version: "^7.0.0", optional: true },
  { name: "zod", version: "^3.25.76 || ^4.1.8", optional: true },
  { name: "ofetch", version: "^1.4.1", optional: true },
  { name: "onnxruntime-node", version: "^1.18.0", optional: true },
  { name: "@xenova/transformers", version: "^2.17.0", optional: true },
];

const REQUIRED_NODE = ">=22.0.0";

function checkNodeVersion(): boolean {
  const version = process.version.slice(1); // Remove 'v'
  const [major] = version.split(".").map(Number);
  if (major < 22) {
    console.error(`❌ Node.js ${REQUIRED_NODE} required, found ${version}`);
    return false;
  }
  console.log(`✅ Node.js ${version} OK`);
  return true;
}

function checkPackageJson(): { hasDeps: boolean; missing: string[] } {
  const pkgPath = resolve(process.cwd(), "package.json");
  if (!existsSync(pkgPath)) {
    return { hasDeps: false, missing: ["package.json not found"] };
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
  const missing = PEER_DEPS
    .filter(d => !allDeps[d.name])
    .map(d => d.name);
  return { hasDeps: true, missing };
}

function installCogmemory(): void {
  console.log("📦 Installing cogmemory...");
  try {
    execSync("npm install cogmemory", { stdio: "inherit" });
    console.log("✅ cogmemory installed");
  } catch {
    console.error("❌ Failed to install cogmemory");
    process.exit(1);
  }
}

function installMissingPeers(missing: string[]): void {
  if (missing.length === 0) return;
  console.log(`📦 Installing missing peer dependencies: ${missing.join(", ")}`);
  try {
    execSync(`npm install ${missing.join(" ")}`, { stdio: "inherit" });
    console.log("✅ Peer dependencies installed");
  } catch {
    console.warn("⚠️  Some peer dependencies failed to install (may be optional)");
  }
}

function verifyImport(): void {
  console.log("🔍 Verifying import...");
  try {
    // Use dynamic import to test
    const testCode = `
      import { CognitiveMemory, createClient, createEmbeddingProvider } from "cogmemory";
      console.log("✅ Import successful");
      console.log("Exports:", Object.keys(await import("cogmemory")).filter(k => !k.startsWith("_")));
    `;
    execSync(`node --input-type=module -e "${testCode.replace(/\n/g, " ")}"`, { stdio: "inherit" });
  } catch {
    console.error("❌ Import verification failed");
    process.exit(1);
  }
}

function main(): void {
  console.log("🧠 Cognitive Memory Skill — Install\n");
  
  if (!checkNodeVersion()) process.exit(1);
  
  const { hasDeps, missing } = checkPackageJson();
  if (!hasDeps) {
    console.warn("⚠️  No package.json found, skipping peer dep check");
  } else if (missing.length > 0) {
    console.log(`⚠️  Missing optional peer dependencies: ${missing.join(", ")}`);
    installMissingPeers(missing);
  } else {
    console.log("✅ All peer dependencies present");
  }
  
  installCogmemory();
  verifyImport();
  
  console.log("\n🎉 Installation complete!");
  console.log("\nNext steps:");
  console.log("  1. Run '/memory init --mode local' to scaffold in-process engine config");
  console.log("  2. Run '/memory init --mode service' to scaffold HTTP client config");
  console.log("  3. Read references/architecture.md for core concepts");
}

main();