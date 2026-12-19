import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APICallError, generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import type * as Ai from "ai";
import type * as AiPackage from "@xenoblade/ai";
import {
  conversationSessionId,
  createModel,
  GENERATION_LIMITS,
  setModelChainsForTest,
  type ModelConfig,
} from "@xenoblade/ai";
import type {
  GenerationRequest,
  GenerationResult,
  GuildMemoryProposal,
  HistoryMessage,
  SoulProposal,
} from "@xenoblade/contracts";

import { containsLeakedToolMarkup, generate, planStep } from "../src/generation";
import { setGuildMemory, setUserMemory } from "../src/db";
import { handleGuildMemoryApply } from "../src/memory";
import { DEFAULT_SOUL, formatSoulSegment, handleSoulApply, setBotSoul } from "../src/soul";
import { createTestD1 } from "./helpers/d1";
import { sourceIn } from "./helpers/memory";

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof Ai>();
  return { ...actual, generateText: vi.fn() };
});

// `createModel` is swapped for a scripted model where a test must run the real
// generateText loop; everything else stays real.
vi.mock("@xenoblade/ai", async (importOriginal) => {
  const actual = await importOriginal<typeof AiPackage>();
  return { ...actual, createModel: vi.fn(actual.createModel) };
});

// MCP connections stay offline; the first-party tools stay real so the audit
// attributes the production tool names.
vi.mock("../src/tools/mcp-clients", () => ({
  connectMcpServers: async () => ({
    tools: {
      github_search: {},
      "artificial-analysis_aa_language_models_free": {},
    },
    clients: [],
  }),
  closeMcpClients: async () => {},
}));

/** One call per first-party tool and per MCP server the chain exposes. */
const CALLED_TOOLS = [
  "web_search",
  "read_url",
  "vision_describe",
  "memory_list",
  "github_search",
  "artificial-analysis_aa_language_models_free",
];

/** Tool results of a run that called each audited tool once. */
const CALLED_TOOL_RESULTS = CALLED_TOOLS.map((toolName) => ({
  toolName,
  input: { query: "x" },
  output: { ok: true },
}));

/** Make `generateText` answer with a normal reply and `toolResults`. */
function stubModel(toolResults: readonly unknown[] = CALLED_TOOL_RESULTS): void {
  vi.mocked(generateText).mockResolvedValue({
    text: "Answer [来源](https://example.com/a).",
    usage: { inputTokens: 12, outputTokens: 34, inputTokenDetails: {} },
    toolResults,
    steps: [{}],
  } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>);
}

/** The system prompt of the primary attempt. */
function systemPrompt(): string {
  return String(vi.mocked(generateText).mock.calls[0]?.[0]?.system);
}

/** Model messages the primary attempt was called with. */
function sentMessages(): Ai.ModelMessage[] {
  return vi.mocked(generateText).mock.calls[0]?.[0]?.messages ?? [];
}

function makeEnv(generation: ModelConfig[], db = createTestD1()): Env {
  setModelChainsForTest({ generation });
  return {
    DB: db,
    INTERNAL_API_TOKEN: "test-internal-token",
    COMMANDCODE_API_KEY: "test-key",
    SESSION_ID_KEY: "test-session-key",
    ARTIFICIAL_ANALYSIS_API_KEY: "test-key",
  } as Env;
}

/** Whether the `call`-th model attempt was sent a native image part. */
function hasImage(call: number): boolean {
  return JSON.stringify(vi.mocked(generateText).mock.calls[call]?.[0]?.messages ?? []).includes(
    '"type":"image"',
  );
}

/** An env on the default Command Code chains. */
function defaultChainEnv(overrides: Partial<Env> = {}): Env {
  setModelChainsForTest(undefined);
  return {
    DB: createTestD1(),
    INTERNAL_API_TOKEN: "test-internal-token",
    COMMANDCODE_API_KEY: "test-key",
    SESSION_ID_KEY: "test-session-key",
    ARTIFICIAL_ANALYSIS_API_KEY: "test-key",
    ...overrides,
  } as Env;
}

/** A test D1 that also records the SQL text of every statement it prepares. */
function recordingDb(): { db: D1Database; queries: string[] } {
  const queries: string[] = [];
  const inner = createTestD1();
  const db = {
    prepare: (query: string) => {
      queries.push(query);
      return inner.prepare(query);
    },
    batch: (statements: D1PreparedStatement[]) => inner.batch(statements),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double wrapping the SQLite facade
  return { db: db as unknown as D1Database, queries };
}

function request(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    messageId: "m1",
    containerId: "discord:g1:c1",
    scopeId: "g1",
    channelId: "c1",
    parentChannelId: null,
    userId: "u1",
    userDisplayName: "User",
    summonKind: "user-mention",
    content: "hello",
    history: [],
    reference: null,
    attachments: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(generateText).mockReset();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  setModelChainsForTest(undefined);
  vi.restoreAllMocks();
});

describe("generate model options", () => {
  it("passes the model's own temperature and output cap to generateText", async () => {
    const env = makeEnv([{ id: "test/primary", temperature: 0.4, maxOutputTokens: 2048 }]);
    stubModel();

    expect((await generate(env, request())).status).toBe("completed");
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({ temperature: 0.4, maxOutputTokens: 2048 }),
    );
  });

  it("uses the shared output cap and sends no temperature when the model sets none", async () => {
    const env = makeEnv([{ id: "test/reasoning" }]);
    stubModel();
    await generate(env, request());

    const options = vi.mocked(generateText).mock.calls[0]?.[0];
    expect(options?.maxOutputTokens).toBe(GENERATION_LIMITS.maxOutputTokens);
    expect(GENERATION_LIMITS.maxOutputTokens).toBe(163_840);
    // Absent, not undefined: reasoning models reject an explicit temperature.
    expect(options).not.toHaveProperty("temperature");
  });

  it("falls back to the fast lane on the default chain and still sends it native images", async () => {
    const env = defaultChainEnv();
    vi.mocked(generateText)
      .mockRejectedValueOnce(new Error("primary transient failure"))
      .mockResolvedValueOnce({
        text: "Described from fallback.",
        usage: { inputTokens: 15, outputTokens: 20, inputTokenDetails: { cacheReadTokens: 10 } },
        toolResults: [],
        steps: [{}],
      } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>);

    const result = await generate(
      env,
      request({
        attachments: [
          {
            id: "a1",
            url: "https://cdn.discordapp.com/attachments/1/2/pic.png",
            contentType: "image/png",
            size: 1234,
          },
        ],
      }),
    );

    expect(result).toMatchObject({
      status: "completed",
      usage: { model: "deepseek/deepseek-v4.1-flash-fast", cacheReadTokens: 10 },
    });
    // Both DeepSeek lanes read images, so the fallback gets the image inline too.
    expect(hasImage(0)).toBe(true);
    expect(hasImage(1)).toBe(true);

    const row = await env.DB.prepare("SELECT model, cache_read_tokens FROM interactions").first<{
      model: string;
      cache_read_tokens: number;
    }>();
    expect(row).toEqual({ model: "deepseek/deepseek-v4.1-flash-fast", cache_read_tokens: 10 });
  });

  it("counts the tokens of a failed attempt and of the fallback in the reported usage", async () => {
    const env = defaultChainEnv();
    vi.mocked(generateText)
      .mockImplementationOnce(async (options) => {
        await options.onStepEnd?.({
          usage: { inputTokens: 100, outputTokens: 7, inputTokenDetails: {} },
        } as never);
        throw new Error("primary died mid-run");
      })
      .mockResolvedValueOnce({
        text: "Fallback answer.",
        usage: { inputTokens: 15, outputTokens: 20, inputTokenDetails: {} },
        toolResults: [],
        steps: [{}],
      } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>);

    const result = await generate(env, request());

    expect(result).toMatchObject({
      status: "completed",
      usage: { model: "deepseek/deepseek-v4.1-flash-fast", inputTokens: 115, outputTokens: 27 },
    });
  });

  it("gives every model call of a conversation one keyed session id, never the container key", async () => {
    const env = defaultChainEnv();
    vi.mocked(createModel).mockClear();
    vi.mocked(generateText)
      .mockRejectedValueOnce(new Error("primary transient failure"))
      .mockResolvedValueOnce({
        text: "Fallback answer.",
        usage: { inputTokens: 1, outputTokens: 1, inputTokenDetails: {} },
        toolResults: [],
        steps: [{}],
      } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>);

    await generate(env, request({ containerId: "discord:111:222:333" }));

    const sessionIds = vi.mocked(createModel).mock.calls.map((call) => call[2]);
    expect(sessionIds).toHaveLength(2);
    expect(new Set(sessionIds).size).toBe(1);
    const sessionId = sessionIds[0] ?? "";
    expect(sessionId).toBe(conversationSessionId(env, "discord:111:222:333"));
    expect(sessionId).toMatch(/^xb_[A-Za-z0-9_-]{22}$/);
    for (const id of ["111", "222", "333", "discord"]) expect(sessionId).not.toContain(id);
  });

  it("makes no model call and reserves no budget when SESSION_ID_KEY is missing", async () => {
    const env = defaultChainEnv({ SESSION_ID_KEY: undefined });
    stubModel();

    const result = await generate(env, request());

    expect(result).toMatchObject({ status: "error", code: "session_id_unavailable" });
    expect(generateText).not.toHaveBeenCalled();
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM generation_reservations").first(),
    ).toEqual({
      n: 0,
    });
  });
});

describe("generate tool audit", () => {
  it("records first-party tools as builtin and MCP tools under their server", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel();
    await generate(env, request());

    const { results } = await env.DB.prepare(
      "SELECT tool_name, server FROM tool_invocations ORDER BY rowid",
    ).all<{ tool_name: string; server: string }>();
    expect(results).toEqual([
      { tool_name: "web_search", server: "builtin" },
      { tool_name: "read_url", server: "builtin" },
      { tool_name: "vision_describe", server: "builtin" },
      { tool_name: "memory_list", server: "builtin" },
      { tool_name: "github_search", server: "github" },
      {
        tool_name: "artificial-analysis_aa_language_models_free",
        server: "artificial-analysis",
      },
    ]);
  });
});

/** Number of rows a run left in `bot_soul`. */
async function storedSouls(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM bot_soul").first<{ n: number }>();
  return row?.n ?? 0;
}

/** Tool results of a run that called `soul_update` once per entry. */
function soulUpdates(...contents: string[]) {
  return contents.map((content, i) => ({
    toolName: "soul_update",
    input: { content, summary: "s" },
    output: {
      status: "proposed",
      proposal: { id: `p${i + 1}`, scopeId: "g1", content, summary: "s" } satisfies SoulProposal,
    },
  }));
}

describe("generate soul", () => {
  it("injects the guild's own soul into the system prompt, before the clock", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    await setBotSoul(env.DB, { scopeId: "g1", content: "Speak like a pirate.", now: 1 });
    stubModel();

    expect((await generate(env, request())).status).toBe("completed");

    const soul = formatSoulSegment("Speak like a pirate.");
    expect(systemPrompt()).toContain(soul);
    expect(systemPrompt().indexOf(soul)).toBeLessThan(systemPrompt().indexOf("Current date:"));
  });

  it("falls back to the built-in soul for a guild without one", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel();

    await generate(env, request());

    expect(systemPrompt()).toContain(formatSoulSegment(DEFAULT_SOUL));
  });

  it("never gives a DM generation a guild's soul", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    await setBotSoul(env.DB, { scopeId: "g1", content: "Speak like a pirate.", now: 1 });
    stubModel();

    await generate(env, request({ scopeId: "dm", containerId: "discord:@me:42", channelId: "42" }));

    expect(systemPrompt()).toContain(formatSoulSegment(DEFAULT_SOUL));
    expect(systemPrompt()).not.toContain("Speak like a pirate.");
  });

  it("returns the latest soul proposal of the run and stores nothing", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel(soulUpdates("First version.", "Second version."));

    const result = await generate(env, request());

    expect(result).toMatchObject({
      status: "completed",
      soulProposal: { id: "p2", scopeId: "g1", content: "Second version." },
    });
    expect(await storedSouls(env.DB)).toBe(0);
  });

  it("omits soulProposal when nothing was proposed, beside whatever memory was proposed", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel([
      {
        toolName: "soul_update",
        input: { content: "x", summary: "s" },
        output: { status: "rejected", reason: "dm_not_allowed" },
      },
      ...guildMemoryCalls(GUILD_SAVE),
    ]);

    const result = await generate(env, request());

    expect(result).not.toHaveProperty("soulProposal");
    expect(result).toMatchObject({ guildMemoryProposals: [{ id: "m1" }] });
  });

  it("records the soul tools as builtin, not as an MCP server named soul", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel([
      {
        toolName: "soul_read",
        input: {},
        output: { scopeId: "g1", content: "old", isDefault: false },
      },
      ...soulUpdates("new"),
    ]);

    await generate(env, request());

    const { results } = await env.DB.prepare(
      "SELECT tool_name, server FROM tool_invocations ORDER BY rowid",
    ).all<{ tool_name: string; server: string }>();
    expect(results).toEqual([
      { tool_name: "soul_read", server: "builtin" },
      { tool_name: "soul_update", server: "builtin" },
    ]);
  });
});

/** First line of the shared-memory block the system prompt carries in a guild. */
const GUILD_MEMORY_HEADER = "What this server asked you to remember";
/** Start of the personal-memory block the system prompt carries for User. */
const USER_MEMORY_HEADER = "What you already know about the triggering user (";

const GUILD_SAVE: GuildMemoryProposal = {
  id: "m1",
  scope: "guild",
  guildId: "g1",
  action: "save",
  category: "fact",
  key: "release day",
  value: "Fridays",
};

const GUILD_DELETE: GuildMemoryProposal = {
  id: "m2",
  scope: "guild",
  guildId: "g1",
  action: "delete",
  key: "tone",
};

/** Tool results of a run whose memory tools proposed each of these guild changes. */
function guildMemoryCalls(...proposals: GuildMemoryProposal[]) {
  return proposals.map((proposal) => ({
    toolName: proposal.action === "save" ? "memory_save" : "memory_delete",
    input: { scope: "guild", key: proposal.key },
    output: { status: "proposed", proposal },
  }));
}

/** Number of rows a run left in `guild_memory`. */
async function storedGuildMemory(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM guild_memory").first<{ n: number }>();
  return row?.n ?? 0;
}

describe("generate guild memory", () => {
  it("injects the guild's shared memory after the soul and ahead of the user's own memory", async () => {
    const { db, queries } = recordingDb();
    const env = makeEnv([{ id: "test/primary" }], db);
    await setBotSoul(env.DB, { scopeId: "g1", content: "Speak like a pirate.", now: 1 });
    await setGuildMemory(env.DB, {
      guildId: "g1",
      category: "fact",
      key: "release day",
      value: "Fridays",
      now: 1,
      source: sourceIn("g1"),
    });
    await setUserMemory(env.DB, {
      userId: "u1",
      category: "fact",
      key: "pet",
      value: "cat",
      source: sourceIn("g1"),
    });
    stubModel();
    queries.length = 0;

    expect((await generate(env, request())).status).toBe("completed");

    const prompt = systemPrompt();
    expect(prompt).toContain(GUILD_MEMORY_HEADER);
    expect(prompt).toContain("- release day: Fridays");
    const soul = prompt.indexOf(formatSoulSegment("Speak like a pirate."));
    const shared = prompt.indexOf(GUILD_MEMORY_HEADER);
    const personal = prompt.indexOf(USER_MEMORY_HEADER);
    expect(soul).toBeLessThan(shared);
    expect(shared).toBeLessThan(personal);
    expect(personal).toBeLessThan(prompt.indexOf("Current date:"));
    // A guild run reads the table once; the DM case below is measured against this.
    expect(queries.filter((query) => query.includes("guild_memory"))).toHaveLength(1);
  });

  it("gives every member of the guild the same prefix through the shared memory, then their own memory", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    await setGuildMemory(env.DB, {
      guildId: "g1",
      category: "fact",
      key: "release day",
      value: "Fridays",
      now: 1,
      source: sourceIn("g1"),
    });
    await setUserMemory(env.DB, {
      userId: "u1",
      category: "fact",
      key: "pet",
      value: "cat",
      source: sourceIn("g1"),
    });
    await setUserMemory(env.DB, {
      userId: "u2",
      category: "fact",
      key: "tea",
      value: "oolong",
      source: sourceIn("g1"),
    });
    stubModel();

    await generate(env, request({ userDisplayName: "Alice" }));
    await generate(env, request({ messageId: "m2", userId: "u2", userDisplayName: "Bob" }));

    const prompts = vi.mocked(generateText).mock.calls.map((call) => String(call[0]?.system));
    expect(prompts).toHaveLength(2);
    // Everything up to the shared entry is byte-identical for both members.
    const [alice, bob] = prompts.map((prompt) =>
      prompt.slice(0, prompt.indexOf("- release day: Fridays")),
    );
    expect(alice).toContain(GUILD_MEMORY_HEADER);
    expect(alice).toBe(bob);
    // After it, each member gets their own memory and nobody else's.
    expect(prompts[0]).toContain("What you already know about the triggering user (");
    expect(prompts[0]).toContain("- pet: cat");
    expect(prompts[0]).not.toContain("- tea: oolong");
    expect(prompts[1]).toContain("What you already know about the triggering user (");
    expect(prompts[1]).toContain("- tea: oolong");
    expect(prompts[1]).not.toContain("- pet: cat");
  });

  it("never gives a DM generation the guild's shared memory, and never queries it", async () => {
    const { db, queries } = recordingDb();
    const env = makeEnv([{ id: "test/primary" }], db);
    await setGuildMemory(env.DB, {
      guildId: "g1",
      category: "fact",
      key: "release day",
      value: "Fridays",
      now: 1,
      source: sourceIn("g1"),
    });
    await setUserMemory(env.DB, {
      userId: "u1",
      category: "fact",
      key: "pet",
      value: "cat",
      source: sourceIn("dm", "42"),
    });
    stubModel();
    queries.length = 0;

    await generate(env, request({ scopeId: "dm", containerId: "discord:@me:42", channelId: "42" }));

    // The user's own memory still arrives; the guild's never does.
    expect(systemPrompt()).toContain("- pet: cat");
    expect(systemPrompt()).not.toContain(GUILD_MEMORY_HEADER);
    expect(systemPrompt()).not.toContain("Fridays");
    expect(queries.some((query) => query.includes("guild_memory"))).toBe(false);
  });

  it("carries no shared-memory block for a guild that has none", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel();

    await generate(env, request());

    expect(systemPrompt()).not.toContain(GUILD_MEMORY_HEADER);
  });

  it("completes without shared memory when the table cannot be read", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    await env.DB.prepare("DROP TABLE guild_memory").run();
    stubModel();

    expect((await generate(env, request())).status).toBe("completed");
    expect(systemPrompt()).not.toContain(GUILD_MEMORY_HEADER);
  });

  it("returns the guild memory proposals of the run in order and stores nothing", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel([
      ...guildMemoryCalls(GUILD_SAVE),
      { toolName: "web_search", output: { results: [] } },
      ...guildMemoryCalls(GUILD_DELETE),
    ]);

    const result = await generate(env, request());

    expect(result).toMatchObject({
      status: "completed",
      guildMemoryProposals: [GUILD_SAVE, GUILD_DELETE],
    });
    expect(await storedGuildMemory(env.DB)).toBe(0);
  });

  it("omits guildMemoryProposals when nothing was proposed, beside whatever soul was proposed", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel([
      {
        toolName: "memory_save",
        input: { scope: "guild", key: "release day", value: "Fridays" },
        output: { status: "rejected", reason: "dm_not_allowed" },
      },
      {
        toolName: "memory_save",
        input: { scope: "user", key: "pet", value: "cat" },
        output: { status: "saved", scope: "user", category: "fact", key: "pet", value: "cat" },
      },
      ...soulUpdates("Calm down."),
    ]);

    const result = await generate(env, request());

    expect(result).not.toHaveProperty("guildMemoryProposals");
    expect(result).toMatchObject({ soulProposal: { content: "Calm down." } });
  });
});

describe("generate history", () => {
  const history: HistoryMessage[] = [
    {
      id: "h1",
      text: "Anyone tried the new API?",
      authorId: "u2",
      authorName: "Bob",
      isBot: false,
      createdAt: 1_000,
    },
    {
      id: "h2",
      text: "Yes, it works.",
      authorId: "bot",
      authorName: "Xenoblade",
      isBot: true,
      createdAt: 1_100,
    },
    {
      id: "h3",
      text: "It broke for me.",
      authorId: "u3",
      authorName: "Cara",
      isBot: false,
      createdAt: 1_200,
    },
  ];

  it("sends each history message once as a speaker-labeled turn, then the labeled request", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel();

    await generate(env, request({ history, content: "  what did everyone say?  " }));

    expect(sentMessages()).toEqual([
      { role: "user", content: "[Bob]: Anyone tried the new API?" },
      { role: "assistant", content: "Yes, it works." },
      { role: "user", content: "[Cara]: It broke for me." },
      {
        role: "user",
        content:
          "[User (triggering user)]: what did everyone say?\n\n[Context scope]\n" +
          "- Readable: this channel (c1) and its threads.\n" +
          "- Everything else in this server is out of scope: do not read, search, quote, or summarize it.",
      },
    ]);
  });

  it("leaves the request unlabeled in a DM, its only speaker", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    stubModel();
    const earlier = { ...history[0]!, id: "h0", authorId: "u1", authorName: "Alice" };

    await generate(
      env,
      request({
        scopeId: "dm",
        containerId: "discord:@me:42",
        channelId: "42",
        history: [earlier],
      }),
    );

    expect(sentMessages()).toEqual([
      { role: "user", content: "[User (triggering user)]: Anyone tried the new API?" },
      { role: "user", content: "hello" },
    ]);
  });

  it("appends the cited-sources reference after the request instead of a second copy of the history", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    await env.DB.prepare(
      `INSERT INTO interaction_sources (interaction_id, container_id, idx, title, url, created_at)
       VALUES ('i0', 'discord:g1:c1', 1, 'Docs', 'https://example.com/docs', ?1)`,
    )
      .bind(Date.now())
      .run();
    stubModel();

    await generate(env, request({ history }));

    const messages = sentMessages();
    const requestMessage = messages.at(-1);
    expect(requestMessage?.role).toBe("user");
    expect(requestMessage?.content).toContain(
      "[User (triggering user)]: hello\n\n[Recently cited sources",
    );
    expect(requestMessage?.content).toContain("[1] Docs — https://example.com/docs");
    const wholePrompt = JSON.stringify(messages);
    for (const text of ["Anyone tried the new API?", "Yes, it works.", "It broke for me."]) {
      expect(wholePrompt.split(text)).toHaveLength(2);
    }
  });
});

/** Run the real generateText loop against `model` for one test. */
async function useRealLoop(model: MockLanguageModelV3): Promise<void> {
  const { generateText: realGenerateText } = await vi.importActual<typeof Ai>("ai");
  vi.mocked(generateText).mockImplementation(realGenerateText);
  vi.mocked(createModel).mockReturnValue(model);
}

/**
 * A model scripted to call `toolCalls[i]` on its i-th step while tools are on
 * offer and allowed (`toolChoice !== "none"`), and to answer with text
 * otherwise or once the script runs out. `offered` and `toolChoices` record
 * what each step saw.
 */
function scriptedModel(toolCalls: ReadonlyArray<{ toolName: string; input: object }>): {
  model: MockLanguageModelV3;
  offered: number[];
  toolChoices: Array<string | undefined>;
} {
  const offered: number[] = [];
  const toolChoices: Array<string | undefined> = [];
  const model = new MockLanguageModelV3({
    doGenerate: async ({ tools, toolChoice }) => {
      offered.push(tools?.length ?? 0);
      toolChoices.push(toolChoice?.type);
      const usage = {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      };
      const call = toolCalls[offered.length - 1];
      if (call !== undefined && (tools?.length ?? 0) > 0 && toolChoice?.type !== "none") {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: `call-${offered.length}`,
              toolName: call.toolName,
              input: JSON.stringify(call.input),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool-calls" },
          usage,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text", text: "Final answer." }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      };
    },
  });
  return { model, offered, toolChoices };
}

const MEMORY_LIST = { toolName: "memory_list", input: {} };
const SOUL_UPDATE = {
  toolName: "soul_update",
  input: { content: "Be calm and precise.", summary: "Calm down the tone." },
};
const GUILD_MEMORY_SAVE = {
  toolName: "memory_save",
  input: { scope: "guild", key: "release day", value: "Fridays" },
};
const USER_MEMORY_SAVE = {
  toolName: "memory_save",
  input: { scope: "user", key: "pet", value: "cat" },
};

const LEAKED_DSML_REPLY = [
  "<｜｜DSML｜｜ calls>",
  '<｜｜DSML｜｜ invoke name="web_search">',
  '<｜｜DSML｜｜ parameter name="query" string="true">test</｜｜DSML｜｜ parameter>',
  "</｜｜DSML｜｜ invoke>",
  "</｜｜DSML｜｜ calls>",
].join("\n");

describe("containsLeakedToolMarkup", () => {
  it("matches canonical fullwidth, doubled fullwidth, and ASCII DSML tool-call tags", () => {
    expect(containsLeakedToolMarkup(LEAKED_DSML_REPLY)).toBe(true);
    expect(containsLeakedToolMarkup('<｜DSML｜function_calls><｜DSML｜invoke name="x">')).toBe(
      true,
    );
    expect(containsLeakedToolMarkup('<||DSML||invoke name="web_search">')).toBe(true);
  });

  it("ignores normal prose and ordinary angle-bracket markup", () => {
    expect(containsLeakedToolMarkup("Here is your answer [来源](<https://example.com>).")).toBe(
      false,
    );
    expect(containsLeakedToolMarkup("DeepSeek uses DSML internally for tool calls.")).toBe(false);
  });
});

describe("generate tool loop", () => {
  it("ends a tool-only run with toolChoice none on the last step while keeping tools defined", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    // The model would keep calling tools forever, given the chance.
    const { model, offered, toolChoices } = scriptedModel(
      Array.from({ length: 16 }, () => MEMORY_LIST),
    );
    await useRealLoop(model);

    const result = await generate(env, request());

    // Eleven steps that may call tools, then a twelfth with `toolChoice: "none"`
    // and `tools` still defined (so OpenRouter serializes `tool_choice: "none"`
    // and keeps the prompt cache warm).
    expect(offered).toHaveLength(12);
    expect(offered.every((count) => count > 0)).toBe(true);
    expect(toolChoices.slice(0, 11).every((choice) => choice !== "none")).toBe(true);
    expect(toolChoices[11]).toBe("none");
    expect(result).toMatchObject({ status: "completed", reply: "Final answer." });
  });

  it("rescues a multi-step run that leaks raw DSML markup without discarding prior tool results", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    let calls = 0;
    const seenToolChoices: Array<string | undefined> = [];
    const model = new MockLanguageModelV3({
      doGenerate: async ({ toolChoice }) => {
        calls += 1;
        seenToolChoices.push(toolChoice?.type);
        const usage = {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        };
        if (calls === 1) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "call-1",
                toolName: "memory_list",
                input: "{}",
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool-calls" },
            usage,
            warnings: [],
          };
        }
        if (calls === 2) {
          return {
            content: [{ type: "text", text: LEAKED_DSML_REPLY }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        }
        return {
          content: [{ type: "text", text: "Rescued answer from gathered tools." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        };
      },
    });
    await useRealLoop(model);

    const result = await generate(env, request());

    expect(calls).toBe(3);
    expect(seenToolChoices[2]).toBe("none");
    expect(result).toMatchObject({
      status: "completed",
      reply: "Rescued answer from gathered tools.",
      usage: { inputTokens: 30, outputTokens: 15 },
    });
    const { results } = await env.DB.prepare("SELECT tool_name FROM tool_invocations").all<{
      tool_name: string;
    }>();
    expect(results).toEqual([{ tool_name: "memory_list" }]);
  });

  it("falls through to the next model when step 1 leaks raw DSML markup", async () => {
    const env = makeEnv([{ id: "test/primary" }, { id: "test/fallback" }]);
    const usage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 5, text: 5, reasoning: 0 },
    };
    const primary = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: LEAKED_DSML_REPLY }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      }),
    });
    const fallback = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: "Clean fallback answer." }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      }),
    });
    const { generateText: realGenerateText } = await vi.importActual<typeof Ai>("ai");
    vi.mocked(generateText).mockImplementation(realGenerateText);
    vi.mocked(createModel).mockReturnValueOnce(primary).mockReturnValueOnce(fallback);

    const result = await generate(env, request());

    expect(result).toMatchObject({
      status: "completed",
      reply: "Clean fallback answer.",
      usage: { model: "test/fallback" },
    });
  });

  it("errors instead of posting raw DSML markup when every model leaks it", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: LEAKED_DSML_REPLY }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        warnings: [],
      }),
    });
    await useRealLoop(model);

    const result = await generate(env, request());

    expect(result).toMatchObject({ status: "error" });
  });

  it("rescues an empty length-truncated reply after prior tool steps without discarding tool results", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    let calls = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        calls += 1;
        const usage = {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 50, text: 0, reasoning: 50 },
        };
        if (calls === 1) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "call-1",
                toolName: "memory_list",
                input: "{}",
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool-calls" },
            usage,
            warnings: [],
          };
        }
        if (calls === 2) {
          return {
            content: [{ type: "text", text: "" }],
            finishReason: { unified: "length", raw: "length" },
            usage,
            warnings: [],
          };
        }
        return {
          content: [{ type: "text", text: "Rescued after length truncation." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        };
      },
    });
    await useRealLoop(model);

    const result = await generate(env, request());

    expect(calls).toBe(3);
    expect(result).toMatchObject({
      status: "completed",
      reply: "Rescued after length truncation.",
    });
    const { results } = await env.DB.prepare("SELECT tool_name FROM tool_invocations").all<{
      tool_name: string;
    }>();
    expect(results).toEqual([{ tool_name: "memory_list" }]);
  });

  it("falls back when primary hits token length limit on step 0, and throws OutputTruncatedError if every model truncates", async () => {
    const env = makeEnv([{ id: "test/primary" }, { id: "test/fallback" }]);
    vi.mocked(generateText)
      .mockResolvedValueOnce({
        text: "",
        finishReason: "length",
        usage: { inputTokens: 100, outputTokens: 16_384, inputTokenDetails: {} },
        toolResults: [],
        steps: [{}],
      } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>)
      .mockResolvedValueOnce({
        text: "",
        finishReason: "length",
        usage: { inputTokens: 100, outputTokens: 16_384, inputTokenDetails: {} },
        toolResults: [],
        steps: [{}],
      } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>);

    const result = await generate(env, request());

    expect(generateText).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      status: "error",
      code: "OutputTruncatedError",
      retryable: false,
    });
    const events = loggedEvents();
    expect(events.filter((e) => e.event === "empty_generation")).toHaveLength(2);
    expect(events.filter((e) => e.event === "attempt_failed")).toEqual([
      expect.objectContaining({
        model: "test/fallback",
        error: "OutputTruncatedError",
        finishReason: "length",
        outputTokens: 16_384,
        steps: 1,
      }),
    ]);
  });

  it("carries a soul_update call back as a proposal and stores nothing", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    const { model } = scriptedModel([SOUL_UPDATE]);
    await useRealLoop(model);

    const result = await generate(env, request());

    expect(result).toMatchObject({
      status: "completed",
      reply: "Final answer.",
      soulProposal: {
        scopeId: "g1",
        content: "Be calm and precise.",
        summary: "Calm down the tone.",
      },
    });
    expect(await storedSouls(env.DB)).toBe(0);

    // What the card shows is what gets stored: the proposal, forwarded as-is.
    if (result.status !== "completed" || result.soulProposal === undefined) {
      throw new Error("expected a completed result with a soul proposal");
    }
    expect(
      await handleSoulApply(env.DB, { proposal: result.soulProposal, updatedBy: "u1" }),
    ).toEqual({ status: "ok", scopeId: "g1" });
    const row = await env.DB.prepare("SELECT content FROM bot_soul").first<{ content: string }>();
    expect(row?.content).toBe(result.soulProposal.content);
  });

  it("brings back no soul proposal from a DM, where the tool refuses", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    const { model } = scriptedModel([SOUL_UPDATE]);
    await useRealLoop(model);

    const result = await generate(
      env,
      request({ scopeId: "dm", containerId: "discord:@me:42", channelId: "42" }),
    );

    expect(result).toMatchObject({ status: "completed", reply: "Final answer." });
    expect(result).not.toHaveProperty("soulProposal");
    expect(await storedSouls(env.DB)).toBe(0);
  });

  it("carries a guild memory_save call back as a proposal for this guild, and stores nothing", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    const { model } = scriptedModel([GUILD_MEMORY_SAVE]);
    await useRealLoop(model);

    const result = await generate(env, request());

    expect(result).toMatchObject({
      status: "completed",
      reply: "Final answer.",
      guildMemoryProposals: [
        {
          scope: "guild",
          guildId: "g1",
          action: "save",
          category: "fact",
          key: "release day",
          value: "Fridays",
        },
      ],
    });
    expect(await storedGuildMemory(env.DB)).toBe(0);

    // What the card shows is what gets stored: the proposal, forwarded as-is.
    if (result.status !== "completed" || result.guildMemoryProposals === undefined) {
      throw new Error("expected a completed result with guild memory proposals");
    }
    const [proposal] = result.guildMemoryProposals;
    if (proposal?.action !== "save") throw new Error("expected one guild memory save proposal");
    expect(
      await handleGuildMemoryApply(env.DB, { proposals: [proposal], updatedBy: "u1" }),
    ).toEqual({ status: "ok", results: [{ id: proposal.id, ok: true }] });
    const row = await env.DB.prepare(
      "SELECT guild_id, key, value, updated_by FROM guild_memory",
    ).first();
    expect(row).toEqual({
      guild_id: "g1",
      key: proposal.key,
      value: proposal.value,
      updated_by: "u1",
    });
  });

  it("brings back no guild memory proposal from a DM, where the tool refuses", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    const { model } = scriptedModel([GUILD_MEMORY_SAVE]);
    await useRealLoop(model);

    const result = await generate(
      env,
      request({ scopeId: "dm", containerId: "discord:@me:42", channelId: "42" }),
    );

    expect(result).toMatchObject({ status: "completed", reply: "Final answer." });
    expect(result).not.toHaveProperty("guildMemoryProposals");
    expect(await storedGuildMemory(env.DB)).toBe(0);
  });

  it("saves the triggering user's own memory at once, with no proposal", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    const { model } = scriptedModel([USER_MEMORY_SAVE]);
    await useRealLoop(model);

    const result = await generate(env, request());

    expect(result).toMatchObject({ status: "completed", reply: "Final answer." });
    expect(result).not.toHaveProperty("guildMemoryProposals");
    const row = await env.DB.prepare("SELECT user_id, key, value FROM user_memory").first();
    expect(row).toEqual({ user_id: "u1", key: "pet", value: "cat" });
  });
});

/** Drive the pipeline through every hang and pause it waits on (fake timers), then read its answer. */
async function settleRun(run: Promise<GenerationResult>): Promise<GenerationResult> {
  await vi.advanceTimersByTimeAsync(300_000);
  return run;
}

/** Wait `ms` of faked time, as an attempt stuck until its timeout does. */
function hang(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** The interaction row a single-run test leaves behind. */
async function recordedRun(db: D1Database): Promise<{ status: string; total_duration_ms: number }> {
  const { results } = await db
    .prepare("SELECT status, total_duration_ms FROM interactions")
    .all<{ status: string; total_duration_ms: number }>();
  return results[0] ?? { status: "missing", total_duration_ms: -1 };
}

/** Every structured event a run logged since the console spy was armed. */
function loggedEvents(): Array<Record<string, unknown>> {
  return vi
    .mocked(console.log)
    .mock.calls.map((line) => JSON.parse(String(line[0])) as Record<string, unknown>);
}

describe("generate log hygiene", () => {
  /** Something only the request, the reply, or the provider's error text could put into a log line. */
  const PRIVATE = "pet-name-Mr-Whiskers-7f3a";

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["a guild", {}],
    ["a DM", { scopeId: "dm", containerId: "discord:@me:42", channelId: "42" }],
  ])(
    "logs no reply text, memory content, or provider error text from %s generation",
    async (_case, scope) => {
      const env = makeEnv([{ id: "test/failing" }, { id: "test/primary" }]);
      await setUserMemory(env.DB, {
        userId: "u1",
        category: "fact",
        key: "pet",
        value: PRIVATE,
        source: sourceIn("g1"),
      });
      const failure = new APICallError({
        message: `provider rejected the prompt about ${PRIVATE}`,
        url: "https://provider.invalid/v1/chat",
        requestBodyValues: {},
        statusCode: 502,
      });
      vi.mocked(generateText)
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce({
          text: `Your pet is ${PRIVATE}.`,
          usage: { inputTokens: 12, outputTokens: 34, inputTokenDetails: {} },
          toolResults: [],
          steps: [{}],
        } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>);

      const result = await settleRun(generate(env, request(scope)));

      expect(result.status).toBe("completed");
      const events = loggedEvents();
      // The failed attempt stays identifiable by name and status, not by its message.
      expect(events.filter((event) => event.event === "attempt_failed")).toEqual([
        {
          event: "attempt_failed",
          messageId: "m1",
          model: "test/failing",
          index: 0,
          retryable: false,
          error: failure.name,
          statusCode: 502,
          durationMs: 0,
        },
      ]);
      // The completion is a length and counts, never a preview.
      expect(events.filter((event) => event.event === "generation_completed")).toEqual([
        expect.objectContaining({ replyLength: `Your pet is ${PRIVATE}.`.length }),
      ]);
      expect(JSON.stringify(events)).not.toContain(PRIVATE);
    },
  );

  it("names the error of a run that failed on every model, and logs nothing else about it", async () => {
    const env = makeEnv([{ id: "test/only" }]);
    vi.mocked(generateText).mockRejectedValueOnce(new Error(`tool read the page about ${PRIVATE}`));

    const result = await settleRun(generate(env, request()));

    expect(result).toMatchObject({ status: "error", code: "Error" });
    const failures = loggedEvents().filter((event) => event.event === "attempt_failed");
    expect(failures).toEqual([
      {
        event: "attempt_failed",
        messageId: "m1",
        model: "test/only",
        index: 0,
        retryable: false,
        error: "Error",
        durationMs: 0,
      },
    ]);
    expect(loggedEvents().filter((event) => event.event === "generation_failed")).toEqual([
      expect.objectContaining({
        model: "test/only",
        error: "Error",
        code: "Error",
        attemptsFailed: 1,
      }),
    ]);
    expect(JSON.stringify(loggedEvents())).not.toContain(PRIVATE);
  });
});

describe("generate chain deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ends a stalled attempt by its step timer and answers from the next model", async () => {
    const env = makeEnv([{ id: "test/a" }, { id: "test/b" }]);
    const timeouts: unknown[] = [];
    vi.mocked(generateText)
      .mockImplementationOnce(async ({ timeout }) => {
        timeouts.push(timeout);
        await hang(90_000);
        throw new DOMException("Step timeout of 90000ms exceeded", "TimeoutError");
      })
      .mockImplementationOnce(async ({ timeout }) => {
        timeouts.push(timeout);
        return {
          text: "From the fallback.",
          usage: { inputTokens: 1, outputTokens: 1, inputTokenDetails: {} },
          toolResults: [],
          steps: [{}],
        } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>;
      });

    const result = await settleRun(generate(env, request()));

    // A stall bound per step, never a total that would cut a healthy run.
    expect(timeouts).toEqual([{ stepMs: 90_000 }, { stepMs: 90_000 }]);
    expect(result).toMatchObject({ status: "completed", reply: "From the fallback." });
  });

  it("closes a run that keeps making progress with a final answer instead of killing it", async () => {
    const env = makeEnv([{ id: "test/a" }, { id: "test/b" }]);
    const choices: Array<string | undefined> = [];
    const notes: string[] = [];
    // Steps of 40s that keep calling tools until the pipeline forbids them.
    vi.mocked(generateText).mockImplementationOnce(async ({ prepareStep, messages }) => {
      let history = messages ?? [];
      for (let stepNumber = 0; ; stepNumber += 1) {
        const plan = await prepareStep?.({
          stepNumber,
          messages: history,
          steps: [],
          model: undefined as never,
        } as never);
        history = plan?.messages ?? history;
        const last = history.at(-1);
        notes.push(typeof last?.content === "string" ? last.content : "");
        choices.push(plan?.toolChoice as string | undefined);
        if (plan?.toolChoice === "none") break;
        await hang(40_000);
      }
      return {
        text: "Answer from what was gathered.",
        usage: { inputTokens: 1, outputTokens: 1, inputTokenDetails: {} },
        toolResults: [],
        steps: choices.map(() => ({})),
      } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>;
    });

    const result = await settleRun(generate(env, request()));

    expect(generateText).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "completed", reply: "Answer from what was gathered." });
    // 240s chain, 60s kept for the answer: tools at 0, 40, 80, 120, 160s; the 200s step answers.
    expect(choices).toEqual([undefined, undefined, undefined, undefined, undefined, "none"]);
    expect(notes[0]).toMatch(
      /^\[Turn budget: about 180s left for tools, 11 tool rounds, 4 web lookups\./,
    );
    expect(notes.at(-1)).toContain("Answer the user now");
    expect(loggedEvents().filter((event) => event.event === "final_step_forced")).toEqual([
      expect.objectContaining({ stepNumber: 5, leftMs: 40_000 }),
    ]);
  });

  it("cuts off an attempt that outlives the chain's deadline", async () => {
    const env = makeEnv([{ id: "test/a" }, { id: "test/b" }]);
    // A tool that ignores its abort signal keeps the first attempt hanging
    // far beyond both its own timeout and the chain's deadline.
    vi.mocked(generateText).mockImplementationOnce(async () => {
      await hang(400_000);
      throw new Error("never reached");
    });

    const result = await settleRun(generate(env, request()));

    // Cut at the deadline with no pause or second attempt, and still a structured answer.
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "error",
      code: "GenerationDeadlineError",
      retryable: true,
    });
    expect(await recordedRun(env.DB)).toEqual({ status: "timeout", total_duration_ms: 240_000 });
  });

  it("gives up instead of starting an attempt the chain has no time for", async () => {
    const env = makeEnv([{ id: "test/a" }, { id: "test/b" }]);
    // The first attempt outlives its own timeout.
    vi.mocked(generateText).mockImplementationOnce(async () => {
      await hang(234_000);
      throw new DOMException("timeout exceeded", "TimeoutError");
    });

    const result = await settleRun(generate(env, request()));

    expect(generateText).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "error", code: "TimeoutError", retryable: true });
    expect(await recordedRun(env.DB)).toEqual({ status: "timeout", total_duration_ms: 237_000 });
  });

  it("reports a late provider rejection as itself, not as the deadline that cut off the fallback", async () => {
    const env = makeEnv([{ id: "test/a" }, { id: "test/b" }]);
    vi.mocked(generateText).mockImplementationOnce(async () => {
      await hang(234_000);
      throw new APICallError({
        message: "model does not support image input",
        url: "https://provider.invalid/v1/chat",
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      });
    });

    const result = await settleRun(generate(env, request()));

    expect(generateText).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "error", code: "AI_APICallError", retryable: false });
    expect(await recordedRun(env.DB)).toEqual({ status: "failed", total_duration_ms: 237_000 });
    expect(loggedEvents().filter((event) => event.event === "generation_failed")).toEqual([
      expect.objectContaining({ code: "AI_APICallError", statusCode: 400, attemptsFailed: 1 }),
    ]);
  });

  it("classifies SDK step vs total TimeoutErrors distinctly and logs the attempt duration", async () => {
    const env = makeEnv([{ id: "test/a" }]);
    vi.mocked(generateText).mockImplementationOnce(async () => {
      await hang(12_000);
      throw new DOMException("Step timeout of 45000ms exceeded", "TimeoutError");
    });

    const result = await settleRun(generate(env, request()));

    expect(result).toMatchObject({
      status: "error",
      code: "StepTimeoutError",
      retryable: true,
    });
    expect(loggedEvents().filter((e) => e.event === "attempt_failed")).toEqual([
      expect.objectContaining({
        model: "test/a",
        error: "StepTimeoutError",
        durationMs: 12_000,
      }),
    ]);
  });
});

describe("language drift guard", () => {
  function reply(text: string, outputTokens = 10) {
    return {
      text,
      usage: { inputTokens: 100, outputTokens, inputTokenDetails: {} },
      toolResults: [],
      steps: [{}],
    } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>;
  }

  function loggedEvents(): Record<string, unknown>[] {
    return vi
      .mocked(console.log)
      .mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
  }

  it("retries a zh user's reply that drifted into Korean once, on the same model, with a language note", async () => {
    const env = makeEnv([{ id: "test/primary" }, { id: "test/fallback" }]);
    vi.mocked(generateText)
      .mockResolvedValueOnce(reply("这个问题的答案是这样的。그리고 다음 단계는 설치입니다.", 20))
      .mockResolvedValueOnce(reply("这个问题的答案是这样的。下一步是安装。", 15));

    const result = await generate(env, request({ content: "怎么安装这个插件？" }));

    expect(result).toMatchObject({
      status: "completed",
      reply: "这个问题的答案是这样的。下一步是安装。",
      usage: { model: "test/primary", inputTokens: 200, outputTokens: 35 },
    });
    expect(generateText).toHaveBeenCalledTimes(2);
    const retry = vi.mocked(generateText).mock.calls[1]?.[0];
    expect(String(retry?.system)).toContain(systemPrompt());
    expect(String(retry?.system)).toMatch(/drifted into Korean[\s\S]*entire reply in Chinese/);
    expect(retry?.toolChoice).toBe("none");
    const events = loggedEvents();
    expect(events).toContainEqual(
      expect.objectContaining({ event: "language_drift_retry", scripts: { hangul: 13 } }),
    );
    expect(events).toContainEqual(expect.objectContaining({ event: "language_drift_corrected" }));
    // Counts only: no log line carries the reply.
    expect(JSON.stringify(events)).not.toContain("그리고");
  });

  it("sends the less drifted attempt when the retry still drifts, and logs counts only", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    vi.mocked(generateText)
      .mockResolvedValueOnce(reply("答案：그리고 다음 단계는 설치입니다."))
      .mockResolvedValueOnce(reply("答案：下一步是安装，그리고 끝."));

    const result = await generate(env, request({ content: "怎么安装？" }));

    expect(result).toMatchObject({ status: "completed", reply: "答案：下一步是安装，그리고 끝." });
    expect(generateText).toHaveBeenCalledTimes(2);
    expect(loggedEvents()).toContainEqual(
      expect.objectContaining({
        event: "language_drift_persisted",
        scripts: { hangul: 13 },
        retryScripts: { hangul: 4 },
        sent: "retry",
      }),
    );
  });

  it("does not retry a zh user's reply that quotes Russian in a code block", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    const text = "错误信息是这样的：\n```\nОшибка: файл не найден\n```\n意思是找不到文件。";
    vi.mocked(generateText).mockResolvedValueOnce(reply(text));

    const result = await generate(env, request({ content: "这个报错什么意思？" }));

    expect(result).toMatchObject({ status: "completed", reply: text });
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("lets a ja user's reply use kana", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    const text = "はい、このプラグインは設定画面からインストールできます。";
    vi.mocked(generateText).mockResolvedValueOnce(reply(text));

    const result = await generate(
      env,
      request({ content: "このプラグインはどうやって入れますか？" }),
    );

    expect(result).toMatchObject({ status: "completed", reply: text });
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("retries a zh user's reply that drifted into kana", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    vi.mocked(generateText)
      .mockResolvedValueOnce(reply("可以的，设定画面からインストールできます。"))
      .mockResolvedValueOnce(reply("可以的，在设置页面安装即可。"));

    const result = await generate(env, request({ content: "这个插件怎么装？" }));

    expect(result).toMatchObject({ status: "completed", reply: "可以的，在设置页面安装即可。" });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("keeps the original reply when the retry fails", async () => {
    const env = makeEnv([{ id: "test/primary" }]);
    const drifted = "答案：그리고 다음 단계는 설치입니다.";
    vi.mocked(generateText)
      .mockResolvedValueOnce(reply(drifted))
      .mockRejectedValueOnce(new Error("upstream 500"));

    const result = await generate(env, request({ content: "怎么安装？" }));

    expect(result).toMatchObject({ status: "completed", reply: drifted });
    expect(loggedEvents()).toContainEqual(
      expect.objectContaining({ event: "language_drift_retry_failed", error: "Error" }),
    );
  });
});

describe("planStep", () => {
  const base = {
    messages: [{ role: "user" as const, content: "这个图什么意思" }],
    now: 0,
    deadlineAt: 240_000,
    finalReserveMs: 60_000,
    webLookupsLeft: 4,
  };

  it("points the first step at an inline image before any tool", () => {
    const plan = planStep({ ...base, stepNumber: 0, imagesInline: true });
    expect(plan.final).toBeNull();
    expect(plan.toolChoice).toBeUndefined();
    expect(plan.messages.at(-1)?.content).toContain("look at it before reaching for any tool");
  });

  it("drops the image hint after the first step and without images", () => {
    expect(
      planStep({ ...base, stepNumber: 1, imagesInline: true }).messages.at(-1)?.content,
    ).not.toContain("image");
    expect(
      planStep({ ...base, stepNumber: 0, imagesInline: false }).messages.at(-1)?.content,
    ).not.toContain("image");
  });

  it("forbids tools on the last step and once only the answer reserve is left", () => {
    expect(planStep({ ...base, stepNumber: 11, imagesInline: false })).toMatchObject({
      toolChoice: "none",
      final: "steps",
    });
    expect(planStep({ ...base, now: 180_000, stepNumber: 2, imagesInline: false })).toMatchObject({
      toolChoice: "none",
      final: "time",
    });
  });
});
