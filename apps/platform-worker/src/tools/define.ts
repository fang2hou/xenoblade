import { jsonSchema, tool } from "ai";
import type { Tool, ToolExecutionOptions } from "ai";
import { z } from "zod";

type ToolContext = Record<string, unknown>;
type JsonSchemaInput = Parameters<typeof jsonSchema>[0];

/** Why a tool call produced no real result, as a stable, content-free code. */
export type ToolFailureCode = "invalid_input" | "tool_failed";

export interface ToolOutcome {
  ok: boolean;
  code?: string;
  /** Items returned, for read tools. */
  count?: number;
}

export interface DefineToolOptions<S extends z.ZodType, O> {
  /** Name used in the `tool_call` log event. */
  name: string;
  description: string;
  input: S;
  execute: (input: z.infer<S>, options: ToolExecutionOptions<ToolContext>) => Promise<O>;
  /** The tool's own result for a call that failed (bad input, or `execute` threw). */
  fail: (code: ToolFailureCode, issues?: readonly z.core.$ZodIssue[]) => O;
  /** Log outcome of a result; by default a result carrying `error`, or a `status` of `error`/`rejected`, is a failure. */
  outcome?: (output: O) => ToolOutcome;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Close every object schema to extra properties, unless it already says what extras may be. */
function closeObjects(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closeObjects);
  if (node === null || typeof node !== "object") return node;
  const entries = Object.entries(node).map(([key, value]) => [key, closeObjects(value)] as const);
  const closed = Object.fromEntries(entries);
  if (closed.type === "object" && closed.properties !== undefined) {
    return { ...closed, additionalProperties: closed.additionalProperties ?? false };
  }
  return closed;
}

/**
 * The JSON Schema a model sees for a Zod input: draft-7, no `$schema` key, and
 * every object closed to extra properties. Models may still send extras;
 * parsing ignores them rather than failing the call.
 */
export function toolJsonSchema(input: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(input, {
    target: "draft-7",
    io: "input",
    unrepresentable: "any",
  });
  const closed: unknown = closeObjects(schema);
  return { ...(isPlainObject(closed) ? closed : {}), additionalProperties: false };
}

function defaultOutcome(output: unknown): ToolOutcome {
  if (output !== null && typeof output === "object") {
    const record = output as Record<string, unknown>;
    if (typeof record.error === "string") return { ok: false, code: record.error };
    if (record.status === "error" || record.status === "rejected") {
      const code = record.code ?? record.reason;
      return { ok: false, ...(typeof code === "string" ? { code } : {}) };
    }
  }
  return { ok: true };
}

/**
 * Run one tool call under the shared rules: a throw becomes the tool's own
 * `fail("tool_failed")` result, and one content-free `tool_call` event is
 * logged with the outcome and duration.
 */
async function observeCall<O>(
  name: string,
  fail: (code: ToolFailureCode) => O,
  outcomeOf: ((output: O) => ToolOutcome) | undefined,
  run: () => Promise<O>,
): Promise<O> {
  const startedAt = Date.now();
  let output: O;
  try {
    output = await run();
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "tool_call_threw",
        tool: name,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    output = fail("tool_failed");
  }
  const outcome = (outcomeOf ?? defaultOutcome)(output);
  console.log(
    JSON.stringify({
      event: "tool_call",
      tool: name,
      ok: outcome.ok,
      ...(outcome.code === undefined ? {} : { code: outcome.code }),
      ...(outcome.count === undefined ? {} : { count: outcome.count }),
      durationMs: Date.now() - startedAt,
    }),
  );
  return output;
}

/**
 * Put an already-built tool under the same rules as `defineTool` without
 * touching its schema or validation: for tools whose hand-written JSON Schema
 * and argument checks are a reviewed safety contract (the admin tools,
 * ADR-016).
 */
export function observeTool<T extends Tool>(
  name: string,
  base: T,
  fail: (code: ToolFailureCode) => unknown,
): T {
  const execute = base.execute;
  if (execute === undefined) return base;
  return {
    ...base,
    execute: (input: never, options: never) =>
      observeCall(name, fail, undefined, async () => execute(input, options)),
  };
}

/**
 * Define a model tool whose Zod `input` is the single source of its type, the
 * JSON Schema the model sees, and the validation of what it sends. Every call
 * logs one `tool_call` event of tool name, outcome, and duration — never an
 * argument or a result — and a call that throws is answered with the tool's
 * own `fail` result instead of failing the turn.
 */
export function defineTool<S extends z.ZodType, O>(
  options: DefineToolOptions<S, O>,
): Tool<z.infer<S>, O, ToolContext> {
  const { name, input } = options;
  const defined = tool<z.infer<S>, unknown, ToolContext>({
    description: options.description,
    // Validation happens below, so a malformed call gets the tool's own
    // `fail("invalid_input")` result rather than an SDK-level tool error.
    inputSchema: jsonSchema<z.infer<S>>(toolJsonSchema(input) as JsonSchemaInput, {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a draft-7 JSON Schema object
      validate: (value) => ({ success: true, value: value as z.infer<S> }),
    }),
    execute: async (rawInput, executeOptions): Promise<unknown> => {
      const raw: unknown = rawInput;
      return observeCall(name, options.fail, options.outcome, async () => {
        // A model may send no arguments at all to a tool whose arguments are all optional.
        const parsed = input.safeParse(raw === undefined ? {} : raw);
        if (!parsed.success) return options.fail("invalid_input", parsed.error.issues);
        return options.execute(parsed.data, executeOptions);
      });
    },
  });
  // The SDK's `tool` overloads cannot carry a generic OUTPUT; `execute` above returns exactly `O`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return defined as Tool<z.infer<S>, O, ToolContext>;
}

/** A model-supplied id or short text: non-blank and at most `max` characters. */
export function shortText(max: number) {
  return z
    .string()
    .max(max)
    .refine((value) => value.trim() !== "", "must not be blank");
}
