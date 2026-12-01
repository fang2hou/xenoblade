/** The slice of the SDK's `LanguageModelUsage` the meter reads. */
export interface UsageLike {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  inputTokenDetails: { cacheReadTokens: number | undefined; cacheWriteTokens: number | undefined };
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  /** `undefined` when no call ever reported the figure (unknown, not zero). */
  cacheReadTokens: number | undefined;
  cacheWriteTokens: number | undefined;
}

export interface AttemptMeter {
  /** Pass as `onStepEnd`: records each finished step as it ends. */
  onStepEnd: (step: { usage: UsageLike }) => void;
  /**
   * Settle the attempt: with the call's final usage when it returned one
   * (authoritative), otherwise with the steps recorded before it failed.
   */
  commit: (final?: UsageLike) => void;
}

function sum(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

/**
 * Token usage of one logical generation across every model call it made —
 * fallback attempts, calls that failed or timed out after finishing some
 * steps, and rescue calls — so reported usage matches what was consumed.
 */
export class UsageMeter {
  #inputTokens = 0;
  #outputTokens = 0;
  #cacheReadTokens: number | undefined;
  #cacheWriteTokens: number | undefined;

  add(usage: UsageLike): void {
    this.#inputTokens += usage.inputTokens ?? 0;
    this.#outputTokens += usage.outputTokens ?? 0;
    this.#cacheReadTokens = sum(this.#cacheReadTokens, usage.inputTokenDetails.cacheReadTokens);
    this.#cacheWriteTokens = sum(this.#cacheWriteTokens, usage.inputTokenDetails.cacheWriteTokens);
  }

  attempt(): AttemptMeter {
    const steps: UsageLike[] = [];
    let settled = false;
    return {
      onStepEnd: (step) => {
        steps.push(step.usage);
      },
      commit: (final) => {
        if (settled) return;
        settled = true;
        for (const usage of final === undefined ? steps : [final]) this.add(usage);
      },
    };
  }

  total(): UsageTotals {
    return {
      inputTokens: this.#inputTokens,
      outputTokens: this.#outputTokens,
      cacheReadTokens: this.#cacheReadTokens,
      cacheWriteTokens: this.#cacheWriteTokens,
    };
  }
}
