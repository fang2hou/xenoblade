import { afterEach, describe, expect, it, vi } from "vitest";
import { ChainNext, runChain, UsageMeter, type ModelConfig } from "../src/index";

const chain: ModelConfig[] = [{ id: "a" }, { id: "b" }, { id: "c" }];

function options(overrides: Partial<Parameters<typeof runChain<string>>[0]> = {}) {
  return {
    chain,
    deadlineAt: Date.now() + 60_000,
    minAttemptMs: 1,
    deadlineError: () => new Error("deadline"),
    attempt: async ({ config }: { config: ModelConfig }) => config.id,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("runChain", () => {
  it("returns the first successful attempt", async () => {
    const result = await runChain(options());
    expect(result).toMatchObject({ value: "a", index: 0, config: { id: "a" } });
  });

  it("falls through failures, reporting each one, and returns the first success", async () => {
    const failures: string[] = [];
    const result = await runChain(
      options({
        attempt: async ({ config }) => {
          if (config.id !== "c") throw new Error(`${config.id} down`);
          return "ok";
        },
        onFailure: ({ attempt }) => failures.push(attempt.config.id),
      }),
    );
    expect(result.value).toBe("ok");
    expect(failures).toEqual(["a", "b"]);
  });

  it("rethrows the last failure when every model fails", async () => {
    await expect(
      runChain(
        options({
          attempt: async ({ config }) => {
            throw new Error(`${config.id} down`);
          },
        }),
      ),
    ).rejects.toThrow("c down");
  });

  it("stops at a fatal error without trying the next model", async () => {
    const tried: string[] = [];
    await expect(
      runChain(
        options({
          attempt: async ({ config }) => {
            tried.push(config.id);
            throw new Error("overflow");
          },
          isFatal: () => true,
        }),
      ),
    ).rejects.toThrow("overflow");
    expect(tried).toEqual(["a"]);
  });

  it("moves on after ChainNext without reporting a failure, and surfaces its reason on the last model", async () => {
    const failures: string[] = [];
    await expect(
      runChain(
        options({
          attempt: async () => {
            throw new ChainNext(new Error("empty"));
          },
          onFailure: ({ attempt }) => failures.push(attempt.config.id),
        }),
      ),
    ).rejects.toThrow("empty");
    expect(failures).toEqual([]);
  });

  it("throws the deadline error when the budget is under the minimum attempt time", async () => {
    await expect(
      runChain(options({ deadlineAt: Date.now() + 100, minAttemptMs: 5_000 })),
    ).rejects.toThrow("deadline");
  });

  it("throws the deadline error for an empty chain", async () => {
    await expect(runChain(options({ chain: [] }))).rejects.toThrow("deadline");
  });

  it("surfaces the last attempt's own failure when the budget runs out before the fallback", async () => {
    vi.useFakeTimers();
    const rejection = new Error("400 rejected");
    const pending = runChain(
      options({
        deadlineAt: Date.now() + 10_000,
        minAttemptMs: 5_000,
        pauseMs: 3_000,
        attempt: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 6_000));
          throw rejection;
        },
      }),
    );
    const settled = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await settled).toBe(rejection);
  });

  it("surfaces a ChainNext reason when the budget runs out before the fallback", async () => {
    vi.useFakeTimers();
    const pending = runChain(
      options({
        deadlineAt: Date.now() + 10_000,
        minAttemptMs: 5_000,
        attempt: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 6_000));
          throw new ChainNext(new Error("empty"));
        },
      }),
    );
    const settled = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await settled).toMatchObject({ message: "empty" });
  });

  it("pauses between a failed attempt and the next model", async () => {
    vi.useFakeTimers();
    let second = false;
    const pending = runChain(
      options({
        pauseMs: 3_000,
        attempt: async ({ config }) => {
          if (config.id === "a") throw new Error("down");
          second = true;
          return "b";
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(2_999);
    expect(second).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).value).toBe("b");
  });

  it("hands each attempt its remaining budget and position", async () => {
    const seen: Array<{ index: number; isLast: boolean; positive: boolean }> = [];
    await runChain(
      options({
        attempt: async ({ index, isLast, remainingMs }) => {
          seen.push({ index, isLast, positive: remainingMs > 0 });
          if (!isLast) throw new Error("next");
          return "done";
        },
      }),
    );
    expect(seen).toEqual([
      { index: 0, isLast: false, positive: true },
      { index: 1, isLast: false, positive: true },
      { index: 2, isLast: true, positive: true },
    ]);
  });
});

function usage(input?: number, output?: number, cacheRead?: number, cacheWrite?: number) {
  return {
    inputTokens: input,
    outputTokens: output,
    inputTokenDetails: { cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
  };
}

describe("UsageMeter", () => {
  it("starts at zero with unknown cache figures", () => {
    expect(new UsageMeter().total()).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    });
  });

  it("commits the final usage of a call that returned, ignoring its recorded steps", () => {
    const meter = new UsageMeter();
    const attempt = meter.attempt();
    attempt.onStepEnd({ usage: usage(10, 1) });
    attempt.onStepEnd({ usage: usage(20, 2) });
    attempt.commit(usage(30, 3, 5));
    expect(meter.total()).toMatchObject({ inputTokens: 30, outputTokens: 3, cacheReadTokens: 5 });
  });

  it("counts the steps a failed call finished before it failed", () => {
    const meter = new UsageMeter();
    const attempt = meter.attempt();
    attempt.onStepEnd({ usage: usage(10, 1) });
    attempt.onStepEnd({ usage: usage(20, 2) });
    attempt.commit();
    expect(meter.total()).toMatchObject({ inputTokens: 30, outputTokens: 3 });
  });

  it("sums across attempts and treats missing figures as unknown, not zero", () => {
    const meter = new UsageMeter();
    meter.add(usage(10, 1));
    expect(meter.total().cacheReadTokens).toBeUndefined();
    meter.add(usage(5, 2, 4, 1));
    meter.add(usage(undefined, undefined, 3));
    expect(meter.total()).toEqual({
      inputTokens: 15,
      outputTokens: 3,
      cacheReadTokens: 7,
      cacheWriteTokens: 1,
    });
  });

  it("settles an attempt once", () => {
    const meter = new UsageMeter();
    const attempt = meter.attempt();
    attempt.commit(usage(10, 1));
    attempt.commit(usage(10, 1));
    expect(meter.total().inputTokens).toBe(10);
  });
});
