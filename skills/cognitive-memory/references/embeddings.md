# Embeddings Reference

## Overview

Hybrid search combines **lexical overlap** (deterministic, free) with **semantic similarity** (embeddings, optional). The in-process engine and service both support this.

---

## Providers

### 1. ONNX (Local, Fast, No Network)

```typescript
import { OnnxEmbeddingProvider, createEmbeddingProvider } from "cogmemory";

// Option A: Direct
const provider = new OnnxEmbeddingProvider({
  modelPath: "./models/all-MiniLM-L6-v2.onnx",  // or Hugging Face model ID
  executionProvider: "cpu",                     // or "cuda", "coreml"
});

// Option B: Factory (recommended)
const provider = await createEmbeddingProvider({
  type: "onnx",
  model: "Xenova/all-MiniLM-L6-v2",  // Downloads on first use
});
```

**Models (download once, cache locally):**
- `Xenova/all-MiniLM-L6-v2` — 384-dim, fast, good quality (default)
- `Xenova/all-mpnet-base-v2` — 768-dim, better quality, slower
- `Xenova/bge-small-en-v1.5` — 384-dim, strong benchmarks

---

### 2. HTTP (Remote Service)

```typescript
import { HttpEmbeddingProvider, createEmbeddingProvider } from "cogmemory";

const provider = new HttpEmbeddingProvider({
  baseUrl: "https://embeddings.myorg.com",
  apiKey: process.env.EMBEDDING_API_KEY,
  model: "text-embedding-3-small",  // or whatever the service expects
});

// Or factory
const provider = await createEmbeddingProvider({
  type: "http",
  baseUrl: "https://embeddings.myorg.com",
  apiKey: process.env.EMBEDDING_API_KEY,
});
```

**Request format (POST /embed):**
```json
{ "inputs": ["text 1", "text 2"], "model": "text-embedding-3-small" }
```
**Response:**
```json
{ "embeddings": [[0.1, -0.2, ...], [0.3, 0.1, ...]] }
```

---

### 3. NoOp (Disabled, Lexical Only)

```typescript
import { NoOpEmbeddingProvider } from "cogmemory";

const provider = new NoOpEmbeddingProvider();
// Returns zero vectors, hybrid score = lexical only
```

---

## Configuration

```typescript
const memory = new CognitiveMemory({
  embeddingProvider: provider,     // Any EmbeddingProvider
  lexicalWeight: 0.7,              // Default: 0.7
  semanticWeight: 0.3,             // Default: 0.3
});
```

**Weights must sum to 1.0** (not enforced, but expected).

---

## Hybrid Scoring

```typescript
// Used by search() when embeddingProvider is configured
function hybridScore(query: string, item: MemoryItem, { lexicalWeight, semanticWeight }) {
  const lexical = overlapScore(queryTokens, itemTokens);  // 0-1
  const semantic = item.embedding 
    ? cosineSimilarity(queryEmbedding, item.embedding)   // -1 to 1, normalized to 0-1
    : 0;
  return lexicalWeight * lexical + semanticWeight * semantic;
}
```

**Search flow with embeddings:**
1. Generate query embedding (once per search)
2. Score all items (L1+L2+L3) with hybrid score
3. Filter `score > 0`, sort descending
4. Collapse paraphrases (`COLLAPSE_THRESHOLD = 0.8`)
5. Return top `limit`

---

## Embedding Generation

**Automatic on `addMemory`:**
```typescript
await memory.addMemory(item, "L1");
// If embeddingProvider configured and item.embedding empty:
//   item.embedding = await embeddingProvider.embed(item.content);
```

**Batch generation (for migrations):**
```typescript
const embeddings = await provider.embedBatch(texts: string[]);
// Returns number[][]
```

---

## Provider Interface

```typescript
interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
  embedBatch?(texts: string[]): Promise<number[][]>;
  dimensions: number;  // e.g., 384
}
```

**Custom provider:** Implement this interface.

---

## Cost & Performance

| Provider | Latency | Cost | Quality | Use Case |
|----------|---------|------|---------|----------|
| ONNX (local) | ~10-50ms | Free | Good | Default, privacy, offline |
| HTTP (remote) | ~50-200ms | API cost | Best | High-quality, shared cache |
| NoOp | 0ms | Free | Lexical only | Baseline, no deps |

---

## Model Download (ONNX)

First run downloads model to cache:
```bash
# Cache location
~/.cache/@xenova/transformers/Xenova_all-MiniLM-L6-v2/
```

**Pre-download for CI/Docker:**
```typescript
// In build script
import { OnnxEmbeddingProvider } from "cogmemory";
await new OnnxEmbeddingProvider({ modelPath: "Xenova/all-MiniLM-L6-v2" });
// Or use @xenova/transformers directly
import { AutoModel } from "@xenova/transformers";
await AutoModel.from_pretrained("Xenova/all-MiniLM-L6-v2");
```

---

## Docker Example

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
# Pre-download ONNX model
RUN node -e "import('@xenova/transformers').then(m => m.AutoModel.from_pretrained('Xenova/all-MiniLM-L6-v2'))"
COPY . .
CMD ["node", "agent.js"]
```

---

## Disabling Embeddings

```typescript
// Option 1: NoOp provider
embeddingProvider: new NoOpEmbeddingProvider(),

// Option 2: Omit entirely (defaults to NoOp internally)
embeddingProvider: undefined,
```

**Lexical-only search** is fast, deterministic, and works well for code/technical content where exact terminology matters.