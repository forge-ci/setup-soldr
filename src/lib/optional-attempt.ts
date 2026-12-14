const ATTEMPT_TIMEOUT_MS = 4_000;
const TOTAL_TIMEOUT_MS = 12_000;

export type OptionalAttemptResult<T> =
  | { kind: "completed"; value: T }
  | { kind: "failed"; error: unknown }
  | { kind: "timed-out"; error: Error };

/** A shared monotonic deadline, started only when an optional backend is tried. */
export class OptionalAttemptBudget {
  private deadline: number | undefined;
  private readonly totalMs: number;
  private readonly attemptMs: number;

  constructor(totalMs = TOTAL_TIMEOUT_MS, attemptMs = ATTEMPT_TIMEOUT_MS) {
    this.totalMs = totalMs;
    this.attemptMs = attemptMs;
  }

  /**
   * Callers pass the signal through to I/O and wait for cancellation to settle
   * before falling back. This keeps a timed-out writer from racing the fallback.
   */
  async run<T>(
    operation: (signal: AbortSignal, timeoutMs: number) => Promise<T>,
    maxMs = this.attemptMs,
  ): Promise<OptionalAttemptResult<T>> {
    const now = performance.now();
    this.deadline ??= now + this.totalMs;
    const timeoutMs = Math.ceil(Math.min(this.deadline - now, this.attemptMs, maxMs));
    if (timeoutMs <= 0) {
      return { kind: "timed-out", error: new Error("optional backend time budget exhausted") };
    }
    const signal = AbortSignal.timeout(timeoutMs);
    const timeout = (): OptionalAttemptResult<T> => ({
      kind: "timed-out", error: new Error(`optional backend timed out after ${timeoutMs}ms`),
    });
    try {
      const value = await operation(signal, timeoutMs);
      return signal.aborted ? timeout() : { kind: "completed", value };
    } catch (error) {
      return signal.aborted ? timeout() : { kind: "failed", error };
    }
  }
}
