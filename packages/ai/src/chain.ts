import type { ModelConfig } from "./index";

export interface ChainAttempt {
  config: ModelConfig;
  index: number;
  isLast: boolean;
  /** Wall-clock budget left for this attempt, in ms. */
  remainingMs: number;
}

/**
 * Thrown from an attempt that produced no usable result without failing
 * (an unparseable verdict, an empty reply): the chain moves to the next model
 * at once — no failure callback, no pause — and surfaces `reason` when the
 * attempt was the last one.
 */
export class ChainNext extends Error {
  readonly reason: Error;
  constructor(reason: Error) {
    super(reason.message);
    this.name = "ChainNext";
    this.reason = reason;
  }
}

export interface RunChainOptions<T> {
  chain: readonly ModelConfig[];
  /** Absolute epoch-ms time by which the whole chain must be done. */
  deadlineAt: number;
  /** Least remaining budget still worth starting an attempt with. */
  minAttemptMs: number;
  /** Error to throw when the budget runs out before an attempt can start. */
  deadlineError: () => Error;
  /** Pause before the next model after a failed attempt. */
  pauseMs?: number;
  attempt: (attempt: ChainAttempt) => Promise<T>;
  /** Called for each failed attempt (not for `ChainNext`); log metadata only. */
  onFailure?: (failure: { attempt: ChainAttempt; error: unknown; durationMs: number }) => void;
  /** Failures that end the chain at once instead of moving to the next model. */
  isFatal?: (error: unknown) => boolean;
}

/**
 * Run `attempt` on each model of a chain, in order, until one returns, all
 * within one wall-clock budget. The one implementation of model failover:
 * deadline arithmetic, the pause between attempts, and the fatal-error rule
 * live here, while what an attempt does (messages, retries, validation) stays
 * with the caller.
 */
export async function runChain<T>(
  options: RunChainOptions<T>,
): Promise<{ value: T; config: ModelConfig; index: number }> {
  const { chain } = options;
  for (const [index, config] of chain.entries()) {
    const startedAt = Date.now();
    const remainingMs = options.deadlineAt - startedAt;
    if (remainingMs < options.minAttemptMs) throw options.deadlineError();
    const attempt: ChainAttempt = {
      config,
      index,
      isLast: index === chain.length - 1,
      remainingMs,
    };
    try {
      return { value: await options.attempt(attempt), config, index };
    } catch (error) {
      if (error instanceof ChainNext) {
        if (attempt.isLast) throw error.reason;
        continue;
      }
      options.onFailure?.({ attempt, error, durationMs: Date.now() - startedAt });
      if (options.isFatal?.(error) === true || attempt.isLast) throw error;
      if (options.pauseMs !== undefined && options.pauseMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, options.pauseMs));
      }
    }
  }
  throw options.deadlineError();
}
