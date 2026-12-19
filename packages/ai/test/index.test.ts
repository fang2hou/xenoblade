import { afterEach, describe, it, expect, vi } from "vitest";
import { generateText, isStepCount, jsonSchema, tool } from "ai";
import {
  ADMIN_GENERATION_LIMITS,
  COMMANDCODE_BASE_URL,
  GENERATION_LIMITS,
  MissingSessionIdError,
  SESSION_ID_HEADER,
  composeSystemPrompt,
  conversationSessionId,
  createModel,
  getModelChain,
  getModelMaxOutputTokens,
  resolveMaxOutputTokens,
  setModelChainsForTest,
  type AiEnv,
  type SessionId,
} from "../src/index";

const env: AiEnv = { COMMANDCODE_API_KEY: "test-key", SESSION_ID_KEY: "test-session-key" };
const SESSION = `xb_${"A".repeat(22)}` as SessionId;

afterEach(() => {
  setModelChainsForTest(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** Stub global fetch with a one-step Chat Completions reply, recording every request. */
function captureRequests(): Captured[] {
  const requests: Captured[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return Response.json({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1_795_610_002,
        model: "m",
        choices: [
          { index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }),
  );
  return requests;
}

describe("getModelChain", () => {
  it("runs generation on DeepSeek V4.1 Flash, then its fast lane, both seeing images", () => {
    expect(getModelChain(env, "generation")).toEqual([
      { id: "deepseek/deepseek-v4.1-flash", temperature: 0.7, thinking: "low", vision: true },
      { id: "deepseek/deepseek-v4.1-flash-fast", temperature: 0.7, thinking: "low", vision: true },
    ]);
  });

  it("runs summarization on DeepSeek V4.1 Flash, then its fast lane", () => {
    expect(getModelChain(env, "summarization")).toEqual([
      { id: "deepseek/deepseek-v4.1-flash", thinking: "low" },
      { id: "deepseek/deepseek-v4.1-flash-fast", thinking: "low" },
    ]);
  });

  it("runs vision on DeepSeek V4.1 Flash, then its fast lane", () => {
    expect(getModelChain(env, "vision")).toEqual([
      { id: "deepseek/deepseek-v4.1-flash", vision: true },
      { id: "deepseek/deepseek-v4.1-flash-fast", vision: true },
    ]);
  });

  it("keeps every chat and vision role on DeepSeek V4.1 Flash, with no other model to fall to", () => {
    for (const role of ["generation", "summarization", "vision"] as const) {
      expect(getModelChain(env, role).map((config) => config.id)).toEqual([
        "deepseek/deepseek-v4.1-flash",
        "deepseek/deepseek-v4.1-flash-fast",
      ]);
    }
  });

  it("caps every chat and vision chain model with a known output ceiling", () => {
    for (const role of ["generation", "summarization", "vision"] as const) {
      for (const config of getModelChain(env, role)) {
        expect(getModelMaxOutputTokens(config), config.id).toBeTypeOf("number");
      }
    }
  });

  it("pins chains through the test seam, leaving other roles on the defaults", () => {
    setModelChainsForTest({ generation: [{ id: "custom/model" }] });
    expect(getModelChain(env, "generation")[0]?.id).toBe("custom/model");
    setModelChainsForTest(undefined);
    expect(getModelChain(env, "generation")[0]?.id).not.toBe("custom/model");
  });

  it("allocates generous output token limits for thinking models on normal and admin turns", () => {
    expect(GENERATION_LIMITS.maxOutputTokens).toBe(163_840);
    expect(ADMIN_GENERATION_LIMITS.maxOutputTokens).toBe(327_680);
  });

  it("clamps requested maxOutputTokens to known per-model hard ceilings", () => {
    const fast = { id: "deepseek/deepseek-v4.1-flash-fast" };
    expect(resolveMaxOutputTokens(fast, ADMIN_GENERATION_LIMITS.maxOutputTokens)).toBe(262_144);
    expect(resolveMaxOutputTokens(fast, GENERATION_LIMITS.maxOutputTokens)).toBe(163_840);
    expect(
      resolveMaxOutputTokens(
        { id: "deepseek/deepseek-v4.1-flash" },
        ADMIN_GENERATION_LIMITS.maxOutputTokens,
      ),
    ).toBe(327_680);
    // An explicit per-model override is respected unless it exceeds the ceiling.
    expect(resolveMaxOutputTokens({ ...fast, maxOutputTokens: 4_096 }, 327_680)).toBe(4_096);
    expect(resolveMaxOutputTokens({ ...fast, maxOutputTokens: 500_000 }, 327_680)).toBe(262_144);
    expect(resolveMaxOutputTokens({ id: "unknown/model" }, 1_000)).toBe(1_000);
  });
});

describe("conversationSessionId", () => {
  it("is stable per container, distinct across containers and keys, and hides the container key", () => {
    const a = conversationSessionId(env, "discord:111:222:333");
    expect(a).toMatch(/^xb_[A-Za-z0-9_-]{22}$/);
    expect(conversationSessionId(env, "discord:111:222:333")).toBe(a);
    expect(conversationSessionId(env, "discord:111:222:334")).not.toBe(a);
    expect(
      conversationSessionId({ SESSION_ID_KEY: "another-key" }, "discord:111:222:333"),
    ).not.toBe(a);
    for (const part of ["111", "222", "333", "discord"]) expect(a).not.toContain(part);
  });

  it("refuses to derive an id without SESSION_ID_KEY", () => {
    expect(() => conversationSessionId({}, "discord:1:2")).toThrow(/SESSION_ID_KEY/);
    expect(() => conversationSessionId({ SESSION_ID_KEY: "  " }, "discord:1:2")).toThrow(
      /SESSION_ID_KEY/,
    );
  });
});

describe("createModel", () => {
  it("throws when COMMANDCODE_API_KEY is missing", () => {
    expect(() => createModel({}, { id: "test/model" }, SESSION)).toThrow(/COMMANDCODE_API_KEY/);
  });

  it("sends every request to the Command Code Provider API with the key and the session id", async () => {
    const requests = captureRequests();
    await generateText({
      model: createModel(env, { id: "deepseek/deepseek-v4.1-flash" }, SESSION),
      prompt: "Hi",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${COMMANDCODE_BASE_URL}/chat/completions`);
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer test-key");
    expect(requests[0]?.headers.get(SESSION_ID_HEADER)).toBe(SESSION);
    expect(requests[0]?.body.model).toBe("deepseek/deepseek-v4.1-flash");
    expect(requests[0]?.body).not.toHaveProperty("session_id");
  });

  it("fails closed before any request when the session id is malformed", async () => {
    const requests = captureRequests();
    const model = createModel(
      env,
      { id: "deepseek/deepseek-v4.1-flash" },
      "discord:111:222" as SessionId,
    );
    await expect(generateText({ model, prompt: "Hi", maxRetries: 0 })).rejects.toThrow(
      MissingSessionIdError,
    );
    expect(requests).toHaveLength(0);
  });

  it("sends reasoning_effort only for a model that sets thinking", async () => {
    const requests = captureRequests();
    await generateText({
      model: createModel(env, { id: "deepseek/deepseek-v4.1-flash", thinking: "low" }, SESSION),
      prompt: "Hi",
    });
    await generateText({
      model: createModel(env, { id: "deepseek/deepseek-v4.1-flash-fast" }, SESSION),
      prompt: "Hi",
    });
    expect(requests[0]?.body.reasoning_effort).toBe("low");
    expect(requests[1]?.body).not.toHaveProperty("reasoning_effort");
  });

  it("clamps max_tokens in the wire body to the model's ceiling", async () => {
    const requests = captureRequests();
    await generateText({
      model: createModel(env, { id: "deepseek/deepseek-v4.1-flash-fast" }, SESSION),
      prompt: "Hi",
      maxOutputTokens: ADMIN_GENERATION_LIMITS.maxOutputTokens,
    });
    expect(requests[0]?.body.max_tokens).toBe(262_144);
  });

  it("executes multi-step tool calling, carrying reasoning_content, the session id, and usage on every step", async () => {
    const requests: Captured[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        if (requests.length === 1) {
          return Response.json({
            id: "chatcmpl-step-1",
            object: "chat.completion",
            created: 1_795_610_000,
            model: "deepseek/deepseek-v4.1-flash",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  reasoning_content: "Let me call echo_tool first.",
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "echo_tool", arguments: JSON.stringify({ q: "ping" }) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 45,
              total_tokens: 165,
              prompt_tokens_details: { cached_tokens: 80 },
              completion_tokens_details: { reasoning_tokens: 30 },
            },
          });
        }
        return Response.json({
          id: "chatcmpl-step-2",
          object: "chat.completion",
          created: 1_795_610_001,
          model: "deepseek/deepseek-v4.1-flash",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Pong.", reasoning_content: "Got pong." },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 180,
            completion_tokens: 25,
            total_tokens: 205,
            prompt_tokens_details: { cached_tokens: 120 },
            completion_tokens_details: { reasoning_tokens: 10 },
          },
        });
      }),
    );

    const result = await generateText({
      model: createModel(env, { id: "deepseek/deepseek-v4.1-flash", thinking: "low" }, SESSION),
      prompt: "Say ping via tool",
      tools: {
        echo_tool: tool({
          description: "Echo input",
          inputSchema: jsonSchema<{ q: string }>({
            type: "object",
            properties: { q: { type: "string" } },
            required: ["q"],
          }),
          execute: async ({ q }) => ({ reply: `${q}:pong` }),
        }),
      },
      stopWhen: isStepCount(4),
    });

    expect(result.text).toBe("Pong.");
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.headers.get(SESSION_ID_HEADER)).toBe(SESSION);
      expect(request.body.reasoning_effort).toBe("low");
    }
    const step2Messages = requests[1]?.body.messages as Array<Record<string, unknown>>;
    expect(step2Messages.find((m) => m.role === "assistant")).toMatchObject({
      reasoning_content: "Let me call echo_tool first.",
    });
    expect(result.totalUsage.inputTokens).toBe(300);
    expect(result.totalUsage.outputTokens).toBe(70);
    expect(result.totalUsage.inputTokenDetails.cacheReadTokens).toBe(200);
    expect(result.totalUsage.outputTokenDetails.reasoningTokens).toBe(40);
  });
});

describe("composeSystemPrompt", () => {
  it("joins non-empty parts", () => {
    expect(composeSystemPrompt({ safety: "Be safe.", base: "Be helpful." })).toBe(
      "Be safe.\n\nBe helpful.",
    );
  });

  it("skips undefined parts", () => {
    expect(composeSystemPrompt({ safety: "Be safe.", persona: "Be concise." })).toBe(
      "Be safe.\n\nBe concise.",
    );
  });

  it("places the soul after the base guidance and before the persona", () => {
    const prompt = composeSystemPrompt({
      safety: "Safety.",
      base: "Memory guidance.",
      soul: "Soul.",
      persona: "Known about the user.",
    });
    expect(prompt).toBe("Safety.\n\nMemory guidance.\n\nSoul.\n\nKnown about the user.");
  });

  it("places the guild's shared memory after the soul and before the persona", () => {
    const prompt = composeSystemPrompt({
      safety: "Safety.",
      base: "Memory guidance.",
      soul: "Soul.",
      guildMemory: "Shared memory.",
      persona: "Known about the user.",
    });
    expect(prompt).toBe(
      "Safety.\n\nMemory guidance.\n\nSoul.\n\nShared memory.\n\nKnown about the user.",
    );
  });

  it("skips an empty soul", () => {
    expect(composeSystemPrompt({ safety: "Safety.", soul: "  ", persona: "Persona." })).toBe(
      "Safety.\n\nPersona.",
    );
  });

  it("appends the clock segment last when now is provided", () => {
    const prompt = composeSystemPrompt({
      safety: "Be safe.",
      persona: "Be concise.",
      now: new Date("2026-08-17T14:32:00.000Z"),
    });
    expect(prompt).toBe(
      "Be safe.\n\nBe concise.\n\n" +
        "Current date: 2026-08-17 (Monday), 14:32 UTC. " +
        'Use this clock for every "today"/"now" reference; never infer the current ' +
        "date from training data or from dates mentioned in the conversation.",
    );
  });

  it("omits the clock segment when now is undefined", () => {
    expect(composeSystemPrompt({ safety: "Be safe." })).toBe("Be safe.");
  });
});
