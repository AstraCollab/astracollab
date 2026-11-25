/**
 * Circuit Breaker for Hosted Memory Backend
 * 
 * Implements a circuit breaker pattern to prevent cascading failures
 * when the hosted memory service is unavailable.
 * 
 * States:
 * - CLOSED: Normal operation, requests go through
 * - OPEN: Service is failing, requests fail fast
 * - HALF_OPEN: Testing if service recovered, limited requests allowed
 */

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  /** Number of consecutive failures before opening the circuit */
  failureThreshold?: number;
  /** Time in ms before transitioning from OPEN to HALF_OPEN */
  resetTimeoutMs?: number;
  /** Number of successful requests in HALF_OPEN before closing */
  successThreshold?: number;
  /** Callback when state changes */
  onStateChange?: (state: CircuitState) => void;
}

export interface CircuitBreakerResult<T> {
  success: boolean;
  value?: T;
  error?: Error;
  state: CircuitState;
}

export class CircuitBreaker {
  private state: CircuitState = "CLOSED";
  private failureCount = 0;
  private successCount = 0;
  private lastFailureTime = 0;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly successThreshold: number;
  private readonly onStateChange?: (state: CircuitState) => void;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 30_000; // 30 seconds
    this.successThreshold = options.successThreshold ?? 2;
    this.onStateChange = options.onStateChange;
  }

  getState(): CircuitState {
    if (this.state === "OPEN") {
      // Check if reset timeout has passed
      if (Date.now() - this.lastFailureTime >= this.resetTimeoutMs) {
        this.transitionToHalfOpen();
      }
    }
    return this.state;
  }

  /**
   * Execute a function with circuit breaker protection.
   * Returns result if successful, throws if circuit is open or function fails.
   */
  async execute<T>(fn: () => Promise<T>): Promise<CircuitBreakerResult<T>> {
    const state = this.getState();
    
    if (state === "OPEN") {
      return {
        success: false,
        error: new Error("Circuit breaker is OPEN - service unavailable"),
        state: "OPEN",
      };
    }

    try {
      const value = await fn();
      this.onSuccess();
      return { success: true, value, state: this.state };
    } catch (error) {
      this.onFailure();
      return {
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
        state: this.state,
      };
    }
  }

  private onSuccess(): void {
    this.failureCount = 0;
    
    if (this.state === "HALF_OPEN") {
      this.successCount++;
      if (this.successCount >= this.successThreshold) {
        this.transitionToClosed();
      }
    }
  }

  private onFailure(): void {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    this.successCount = 0;

    if (this.state === "HALF_OPEN") {
      // Any failure in HALF_OPEN goes back to OPEN
      this.transitionToOpen();
    } else if (this.state === "CLOSED" && this.failureCount >= this.failureThreshold) {
      this.transitionToOpen();
    }
  }

  private transitionToOpen(): void {
    if (this.state !== "OPEN") {
      this.state = "OPEN";
      this.onStateChange?.(this.state);
    }
  }

  private transitionToHalfOpen(): void {
    this.state = "HALF_OPEN";
    this.successCount = 0;
    this.onStateChange?.(this.state);
  }

  private transitionToClosed(): void {
    this.state = "CLOSED";
    this.failureCount = 0;
    this.successCount = 0;
    this.onStateChange?.(this.state);
  }

  reset(): void {
    this.state = "CLOSED";
    this.failureCount = 0;
    this.successCount = 0;
    this.lastFailureTime = 0;
  }
}

/**
 * Exponential backoff retry with jitter
 */
export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
}

const DEFAULT_RETRY_OPTIONS: Required<RetryOptions> = {
  maxRetries: 3,
  baseDelayMs: 500,
  maxDelayMs: 10_000,
  jitter: true,
};

/**
 * Execute a function with exponential backoff retry
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const opts = { ...DEFAULT_RETRY_OPTIONS, ...options };
  let lastError: Error;

  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      
      if (attempt === opts.maxRetries) {
        throw lastError;
      }

      // Calculate delay with exponential backoff and optional jitter
      const delay = Math.min(
        opts.baseDelayMs * Math.pow(2, attempt),
        opts.maxDelayMs
      );
      
      const finalDelay = opts.jitter 
        ? delay * (0.5 + Math.random() * 0.5) // 50-100% of delay
        : delay;

      await new Promise(resolve => setTimeout(resolve, finalDelay));
    }

    // This should never be reached due to the throw above, but TypeScript needs it
    throw lastError!;
  }

  throw lastError!;
}

/**
 * Write queue for buffering writes during outages
 */
export interface QueuedWrite {
  type: "remember" | "forget" | "resolveTension" | "postTurnAsync";
  payload: unknown;
  timestamp: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class WriteQueue {
  private queue: QueuedWrite[] = [];
  private processing = false;
  private flushFn: (writes: QueuedWrite[]) => Promise<void>;

  constructor(flushFn: (writes: QueuedWrite[]) => Promise<void>) {
    this.flushFn = flushFn;
  }

  enqueue<T>(write: Omit<QueuedWrite, "timestamp" | "resolve" | "reject">): Promise<T> {
    return new Promise((resolve, reject) => {
      this.queue.push({
        ...write,
        timestamp: Date.now(),
        resolve: resolve as (value: unknown) => void,
        reject,
      });
    });
  }

  async flush(): Promise<void> {
    if (this.processing || this.queue.length === 0) return;
    
    this.processing = true;
    const writes = [...this.queue];
    this.queue = [];

    try {
      await this.flushFn(writes);
      for (const write of writes) {
        write.resolve(undefined);
      }
    } catch (error) {
      for (const write of writes) {
        write.reject(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      this.processing = false;
      
      // Process any writes that were added during flush
      if (this.queue.length > 0) {
        this.flush();
      }
    }
  }

  get size(): number {
    return this.queue.length;
  }

  clear(): void {
    const error = new Error("Write queue cleared");
    for (const write of this.queue) {
      write.reject(error);
    }
    this.queue = [];
  }
}