declare module 'onnxruntime-node' {
  export interface InferenceSession {
    run(feeds: Record<string, unknown>): Promise<Record<string, unknown>>;
  }
  export class InferenceSession {
    static create(path: string, options?: unknown): Promise<InferenceSession>;
    inputNames: string[];
    outputNames: string[];
    run(feeds: Record<string, unknown>): Promise<Record<string, unknown>>;
  }
  export class Tensor {
    constructor(type: string, data: Float32Array | Int64Array, dims: number[]);
    readonly data: Float32Array | Int64Array;
    readonly dims: number[];
    readonly type: string;
  }
}