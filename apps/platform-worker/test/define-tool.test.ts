import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { tool } from "ai";

import { defineTool, observeTool, shortText, toolJsonSchema } from "../src/tools/define";

const options = { toolCallId: "t1", messages: [], context: {} };

type Out = { ok: true; echoed: string } | { status: "error"; code: string };

function echoTool(execute?: (input: { text: string }) => Promise<Out>) {
  return defineTool({
    name: "echo",
    description: "Echo text.",
    input: z.object({
      text: shortText(20).describe("What to echo."),
      times: z.number().optional(),
    }),
    execute: execute ?? (async ({ text }): Promise<Out> => ({ ok: true, echoed: text })),
    fail: (code): Out => ({ status: "error", code }),
  });
}

function logged(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("toolJsonSchema", () => {
  it("emits draft-7 object schema without $schema, closed to extra properties", () => {
    const schema = toolJsonSchema(
      z.object({ query: z.string().describe("The query."), limit: z.number().optional() }),
    );
    expect(schema).toEqual({
      type: "object",
      properties: {
        query: { type: "string", description: "The query." },
        limit: { type: "number" },
      },
      required: ["query"],
      additionalProperties: false,
    });
  });
});

describe("defineTool", () => {
  it("runs execute with parsed input and logs one content-free tool_call", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await echoTool().execute?.({ text: "secret words" }, options);
    expect(result).toEqual({ ok: true, echoed: "secret words" });
    const events = logged(log);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "tool_call", tool: "echo", ok: true });
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  it("answers input that does not match with the tool's own invalid_input result", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const execute = vi.fn();
    const tool = echoTool(execute);
    for (const bad of [{}, { text: 5 }, { text: "   " }, { text: "x".repeat(21) }, null, "str"]) {
      expect(await tool.execute?.(bad as never, options)).toEqual({
        status: "error",
        code: "invalid_input",
      });
    }
    expect(execute).not.toHaveBeenCalled();
    expect(logged(log)[0]).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("ignores extra properties the model adds", async () => {
    const result = await echoTool().execute?.({ text: "hi", unexpected: true } as never, options);
    expect(result).toEqual({ ok: true, echoed: "hi" });
  });

  it("answers a thrown error with fail(tool_failed) and logs only the error name", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const tool = echoTool(async () => {
      throw new TypeError("contains user text");
    });
    expect(await tool.execute?.({ text: "hi" }, options)).toEqual({
      status: "error",
      code: "tool_failed",
    });
    const events = logged(log);
    expect(events[0]).toEqual({ event: "tool_call_threw", tool: "echo", error: "TypeError" });
    expect(JSON.stringify(events)).not.toContain("user text");
    expect(events[1]).toMatchObject({ event: "tool_call", ok: false, code: "tool_failed" });
  });

  it("hands the SDK a schema that never rejects, so validation stays with the tool", async () => {
    const tool = echoTool();
    const schema = tool.inputSchema as unknown as {
      validate: (value: unknown) => Promise<{ success: boolean }> | { success: boolean };
    };
    expect(await schema.validate({ nonsense: 1 })).toMatchObject({ success: true });
  });
});

describe("observeTool", () => {
  const fail = (code: string) => ({ status: "error", code });

  it("keeps the wrapped tool's schema and result, and logs one content-free tool_call", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const base = tool({
      description: "Plan something.",
      inputSchema: z.object({ secret: z.string() }),
      execute: async () => ({ status: "proposed" }),
    });
    const wrapped = observeTool("plan", base, fail);
    expect(wrapped.description).toBe("Plan something.");
    expect(wrapped.inputSchema).toBe(base.inputSchema);
    expect(await wrapped.execute?.({ secret: "hunter2" } as never, options)).toEqual({
      status: "proposed",
    });
    const events = logged(log);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "tool_call", tool: "plan", ok: true });
    expect(JSON.stringify(events)).not.toContain("hunter2");
  });

  it("answers a throw with the failure result instead of failing the turn", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const wrapped = observeTool(
      "plan",
      tool({
        description: "Plan something.",
        inputSchema: z.object({}),
        execute: async (): Promise<unknown> => {
          throw new Error("boom");
        },
      }),
      fail,
    );
    expect(await wrapped.execute?.({} as never, options)).toEqual({
      status: "error",
      code: "tool_failed",
    });
  });
});
