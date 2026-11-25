/**
 * Embedding provider interface for semantic recall.
 *
 * Supports multiple backends:
 * - ONNX Runtime (local, fast, no network)
 * - HTTP API (OpenAI, Cohere, etc.)
 * - Custom function
 *
 * The embedding dimension is expected to be 384 (all-MiniLM-L6-v2 / bge-small-en-v1.5)
 * or 768 (larger models). The code handles any dimension.
 */

export interface EmbeddingProvider {
  /** Embed a single text. */
  embed(text: string): Promise<number[]>;
  /** Embed multiple texts in batch. */
  embedBatch(texts: string[]): Promise<number[][]>;
  /** Embedding dimension. */
  readonly dimension: number;
  /** Provider name for debugging. */
  readonly name: string;
}

/** Cosine similarity between two vectors. */
export const cosineSimilarity = (a: readonly number[], b: readonly number[]): number => {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    dot += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
};

/** Normalize a vector to unit length. */
export const normalizeVector = (v: readonly number[]): number[] => {
  const norm = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
  if (norm === 0) return [...v];
  return v.map((x) => x / norm);
};

/**
 * ONNX Runtime embedding provider using all-MiniLM-L6-v2 (384 dim) or bge-small-en-v1.5 (384 dim).
 *
 * Requires `onnxruntime-node` peer dependency. The model file must be provided.
 */
export class OnnxEmbeddingProvider implements EmbeddingProvider {
  private session: unknown = null;
  private tokenizer: unknown = null;
  readonly dimension: number;
  readonly name = "onnx";

  constructor(private readonly modelPath: string) {
    this.dimension = 384; // all-MiniLM-L6-v2 and bge-small-en-v1.5 both use 384
  }

  /** Initialize the ONNX session and tokenizer. Must be called before use. */
  async initialize(): Promise<void> {
    // Dynamic import to avoid requiring onnxruntime-node when not used
    const ort = await import("onnxruntime-node");
    const { AutoTokenizer } = await import("@xenova/transformers");

    this.session = await ort.InferenceSession.create(this.modelPath);
    this.tokenizer = await AutoTokenizer.from_pretrained("Xenova/all-MiniLM-L6-v2");
  }

  async embed(text: string): Promise<number[]> {
    const results = await this.embedBatch([text]);
    return results[0] ?? new Array(this.dimension).fill(0);
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (!this.session || !this.tokenizer) {
      throw new Error("OnnxEmbeddingProvider not initialized. Call initialize() first.");
    }

    const ort = await import("onnxruntime-node");

    // Tokenize all texts
    const encoded = (this.tokenizer as any)(texts, {
      padding: true,
      truncation: true,
      maxLength: 256,
      returnTensors: "np",
    });

    const inputIds = new ort.Tensor("int64", encoded.input_ids.data, encoded.input_ids.dims);
    const attentionMask = new ort.Tensor("int64", encoded.attention_mask.data, encoded.attention_mask.dims);

    // Run inference
    const feeds = { input_ids: inputIds, attention_mask: attentionMask };
    const results = await (this.session as any).run(feeds);

    // Mean pooling - average over sequence length, weighted by attention mask
    const lastHiddenState = results.last_hidden_state ?? results[0];
    const embeddings: number[][] = [];

    const data = lastHiddenState.data as Float32Array;
    const [batchSize, seqLen, hiddenSize] = lastHiddenState.dims as [number, number, number];

    for (let b = 0; b < batchSize; b++) {
      const vec = new Float32Array(hiddenSize);
      vec.fill(0);
      let tokenCount = 0;
      for (let s = 0; s < seqLen; s++) {
        const maskIdx = b * seqLen + s;
        const maskVal = encoded.attention_mask.data[maskIdx];
        if (maskVal === 1) {
          const offset = (b * seqLen + s) * hiddenSize;
          for (let h = 0; h < hiddenSize; h++) {
            const dataVal = data[offset + h];
            if (dataVal !== undefined) {
              vec[h] = (vec[h] ?? 0) + dataVal;
            }
          }
          tokenCount++;
        }
      }
      // Average
      for (let h = 0; h < hiddenSize; h++) {
        vec[h] = (vec[h] ?? 0) / Math.max(1, tokenCount);
      }
      // Normalize
      embeddings.push(normalizeVector(Array.from(vec)));
    }

    return embeddings;
  }
}

/**
 * HTTP-based embedding provider (OpenAI-compatible API).
 */
export class HttpEmbeddingProvider implements EmbeddingProvider {
  readonly dimension: number;
  readonly name = "http";

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
    dimension: number = 1536, // text-embedding-3-small default
  ) {
    this.dimension = dimension;
  }

  async embed(text: string): Promise<number[]> {
    const results = await this.embedBatch([text]);
    return results[0] ?? new Array(this.dimension).fill(0);
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const response = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ model: this.model, input: texts }),
    });

    if (!response.ok) {
      throw new Error(`Embedding API error: ${response.status} ${await response.text()}`);
    }

    const data = await response.json();
    return data.data
      .sort((a: any, b: any) => a.index - b.index)
      .map((d: any) => d.embedding);
  }
}

/**
 * No-op embedding provider (disables semantic recall).
 */
export class NoOpEmbeddingProvider implements EmbeddingProvider {
  readonly dimension = 0;
  readonly name = "none";

  async embed(_text: string): Promise<number[]> {
    return [];
  }

  async embedBatch(_texts: string[]): Promise<number[][]> {
    return [];
  }
}

/** Create an embedding provider from configuration. */
export interface EmbeddingConfig {
  type: "onnx" | "http" | "none";
  /** For onnx: path to .onnx model file */
  modelPath?: string;
  /** For http: API base URL */
  baseUrl?: string;
  /** For http: API key */
  apiKey?: string;
  /** For http: model name */
  model?: string;
  /** For http: embedding dimension */
  dimension?: number;
}

export const createEmbeddingProvider = async (config: EmbeddingConfig): Promise<EmbeddingProvider> => {
  switch (config.type) {
    case "onnx": {
      if (!config.modelPath) throw new Error("modelPath required for onnx provider");
      const provider = new OnnxEmbeddingProvider(config.modelPath);
      await provider.initialize();
      return provider;
    }
    case "http": {
      if (!config.baseUrl || !config.apiKey || !config.model) {
        throw new Error("baseUrl, apiKey, and model required for http provider");
      }
      return new HttpEmbeddingProvider(config.baseUrl, config.apiKey, config.model, config.dimension);
    }
    case "none":
    default:
      return new NoOpEmbeddingProvider();
  }
};