import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Ai from "ai";
import { generateText } from "ai";
import type { GenerationRequest, IndexedMessageUpsert } from "@xenoblade/contracts";

import { generate } from "../src/generation";
import {
  botTurnMessageId,
  getIndexedMessageById,
  handleMessageIngest,
  recordBotTurn,
  searchIndexedMessages,
} from "../src/history-index";
import { createTestD1 } from "./helpers/d1";

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return { ...actual, generateText: vi.fn<typeof actual.generateText>() };
});

const NOW = 1_800_000_000_000;
const G1 = "g1";
const C1 = "c1";

const scope = (guildId = G1) => ({
  guildId,
  allowedChannels: null,
  now: NOW,
});

function turn(overrides: Partial<Parameters<typeof recordBotTurn>[1]> = {}) {
  return {
    guildId: G1,
    channelId: C1,
    parentChannelId: null,
    triggerMessageId: "t1",
    reply: "The release is on Friday, per the changelog.",
    now: NOW - 1000,
    ...overrides,
  };
}

function echo(id: string, overrides: Partial<IndexedMessageUpsert> = {}): IndexedMessageUpsert {
  return {
    messageId: id,
    channelId: C1,
    parentChannelId: null,
    authorId: "bot",
    authorName: "Xenoblade",
    isBot: true,
    content: "The release is on Friday, per the changelog.",
    replyToId: "t1",
    createdAt: NOW - 900,
    updatedAt: NOW - 900,
    ...overrides,
  };
}

const ingest = (db: D1Database, body: Record<string, unknown>) =>
  handleMessageIngest(db, { guildId: G1, upserts: [], deletes: [], ...body }, NOW);

const count = async (db: D1Database, where = "1 = 1") =>
  (
    await db
      .prepare(`SELECT COUNT(*) AS n FROM guild_messages WHERE ${where}`)
      .first<{ n: number }>()
  )?.n ?? 0;

const ftsCount = async (db: D1Database) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM guild_messages_fts").first<{ n: number }>())?.n ?? 0;

describe("recordBotTurn", () => {
  it("stores a reply whole, linked to its prompt, and finds it by search", async () => {
    const db = createTestD1();
    expect(await recordBotTurn(db, turn())).toBe(true);

    const stored = await getIndexedMessageById(db, {
      ...scope(),
      messageId: botTurnMessageId("t1"),
    });
    expect(stored).toMatchObject({
      isBot: true,
      replyToId: "t1",
      channelId: C1,
      content: "The release is on Friday, per the changelog.",
    });
    const hits = await searchIndexedMessages(db, { ...scope(), query: "changelog", limit: 5 });
    expect(hits.map((hit) => hit.messageId)).toEqual([botTurnMessageId("t1")]);
    expect(await count(db, "kind = 'bot_turn'")).toBe(1);
  });

  it("is idempotent per prompt and clamps a long reply", async () => {
    const db = createTestD1();
    await recordBotTurn(db, turn({ reply: "first" }));
    await recordBotTurn(db, turn({ reply: "x".repeat(9000) }));
    expect(await count(db)).toBe(1);
    expect(await ftsCount(db)).toBe(1);
    const stored = await getIndexedMessageById(db, {
      ...scope(),
      messageId: botTurnMessageId("t1"),
    });
    expect(Array.from(stored?.content ?? "")).toHaveLength(4000);
  });

  it("refuses the DM scope and an empty reply", async () => {
    const db = createTestD1();
    expect(await recordBotTurn(db, turn({ guildId: "dm" }))).toBe(false);
    expect(await recordBotTurn(db, turn({ reply: "   " }))).toBe(false);
    expect(await count(db)).toBe(0);
  });

  it("is not readable from another guild, and expires with the retention window", async () => {
    const db = createTestD1();
    await recordBotTurn(db, turn());
    expect(
      await getIndexedMessageById(db, { ...scope("g2"), messageId: botTurnMessageId("t1") }),
    ).toBeNull();
    const old = turn({ triggerMessageId: "t0", now: NOW - 91 * 24 * 60 * 60 * 1000 });
    await recordBotTurn(db, old);
    await ingest(db, {});
    expect(await count(db, "message_id = 'bot-turn:t0'")).toBe(0);
    expect(await count(db, "message_id = 'bot-turn:t1'")).toBe(1);
  });
});

describe("linking a posted reply", () => {
  it("drops echoes the gateway already indexed and records the message ids", async () => {
    const db = createTestD1();
    await ingest(db, { upserts: [echo("r1"), echo("r2", { content: "second chunk" })] });
    expect(await count(db, "kind = 'message'")).toBe(2);
    await recordBotTurn(db, turn());

    await ingest(db, { botReplies: [{ triggerMessageId: "t1", replyMessageIds: ["r1", "r2"] }] });

    expect(await count(db, "kind = 'message'")).toBe(0);
    expect(await ftsCount(db)).toBe(1);
    const row = await db
      .prepare("SELECT reply_message_ids_json AS ids FROM guild_messages WHERE kind = 'bot_turn'")
      .first<{ ids: string }>();
    expect(JSON.parse(row?.ids ?? "[]")).toEqual(["r1", "r2"]);
  });

  it("keeps later echoes and edits of a linked reply out of the index", async () => {
    const db = createTestD1();
    await recordBotTurn(db, turn());
    await ingest(db, { botReplies: [{ triggerMessageId: "t1", replyMessageIds: ["r1"] }] });

    const result = await ingest(db, { upserts: [echo("r1"), echo("other", { isBot: false })] });

    expect(result).toMatchObject({ status: "ok", upserted: 1 });
    expect(await count(db, "message_id = 'r1'")).toBe(0);
    expect(await count(db, "message_id = 'other'")).toBe(1);
  });

  it("changes nothing for a prompt with no stored turn", async () => {
    const db = createTestD1();
    await ingest(db, { upserts: [echo("r1")] });
    await ingest(db, { botReplies: [{ triggerMessageId: "unknown", replyMessageIds: ["r1"] }] });
    expect(await count(db, "message_id = 'r1'")).toBe(1);
  });

  it("removes the turn when one of its messages is deleted", async () => {
    const db = createTestD1();
    await recordBotTurn(db, turn());
    await recordBotTurn(db, turn({ triggerMessageId: "t2", reply: "another one" }));
    await ingest(db, {
      botReplies: [
        { triggerMessageId: "t1", replyMessageIds: ["r1", "r2"] },
        { triggerMessageId: "t2", replyMessageIds: ["r3"] },
      ],
    });

    await ingest(db, { deletes: ["r2"] });

    expect(await count(db, "kind = 'bot_turn'")).toBe(1);
    expect(await count(db, "message_id = 'bot-turn:t2'")).toBe(1);
    expect(await ftsCount(db)).toBe(1);
  });

  it("never lets a guild link or delete another guild's turns", async () => {
    const db = createTestD1();
    await recordBotTurn(db, turn());
    await ingest(db, { botReplies: [{ triggerMessageId: "t1", replyMessageIds: ["r1"] }] });

    await handleMessageIngest(
      db,
      {
        guildId: "g2",
        upserts: [],
        deletes: ["r1"],
        botReplies: [{ triggerMessageId: "t1", replyMessageIds: ["x"] }],
      },
      NOW,
    );

    expect(await count(db, "kind = 'bot_turn'")).toBe(1);
    const row = await db
      .prepare("SELECT reply_message_ids_json AS ids FROM guild_messages")
      .first<{ ids: string }>();
    expect(JSON.parse(row?.ids ?? "[]")).toEqual(["r1"]);
  });

  it.each([
    [{ botReplies: "no" }],
    [{ botReplies: [{ triggerMessageId: "t1", replyMessageIds: [] }] }],
    [{ botReplies: [{ triggerMessageId: "t1", replyMessageIds: Array(11).fill("r") }] }],
    [{ botReplies: Array(21).fill({ triggerMessageId: "t", replyMessageIds: ["r"] }) }],
  ])("rejects a malformed link list %#", async (body) => {
    expect(await ingest(createTestD1(), body)).toEqual({ status: "error", code: "invalid_body" });
  });
});

describe("generation stores bot turns", () => {
  beforeEach(() => {
    vi.mocked(generateText).mockReset();
    vi.mocked(generateText).mockResolvedValue({
      text: "Deploys happen on Fridays.",
      usage: { inputTokens: 1, outputTokens: 1, inputTokenDetails: {} },
      toolResults: [],
      steps: [{}],
    } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  const env = (flag: string | undefined, db = createTestD1()) =>
    ({
      DB: db,
      INTERNAL_API_TOKEN: "t",
      OPENROUTER_API_KEY: "k",
      MODEL_CONFIG: JSON.stringify({ generation: [{ id: "test/primary" }] }),
      ...(flag === undefined ? {} : { CONTEXT_ASSEMBLY: flag }),
    }) as Env;

  const req = (overrides: Partial<GenerationRequest> = {}): GenerationRequest => ({
    messageId: "m1",
    containerId: "discord:g1:c1",
    scopeId: "g1",
    channelId: "c1",
    parentChannelId: null,
    publicChannelIds: ["c1"],
    userId: "u1",
    userDisplayName: "User",
    summonKind: "user-mention",
    content: "when do we deploy?",
    history: [],
    reference: null,
    attachments: [],
    ...overrides,
  });

  const stored = (e: Env) => count(e.DB, "kind = 'bot_turn'");

  it("stores the reply when the guild's flag is on and the channel is public", async () => {
    const e = env("on");
    await generate(e, req());
    expect(await stored(e)).toBe(1);
    const row = await getIndexedMessageById(e.DB, {
      guildId: "g1",
      allowedChannels: null,
      now: Date.now(),
      messageId: botTurnMessageId("m1"),
    });
    expect(row).toMatchObject({ content: "Deploys happen on Fridays.", replyToId: "m1" });
  });

  it("stores a thread reply under its thread and parent", async () => {
    const e = env("g1");
    await generate(
      e,
      req({
        containerId: "discord:g1:c1:t9",
        channelId: "t9",
        parentChannelId: "c1",
        publicChannelIds: ["c1", "t9"],
      }),
    );
    const row = await e.DB.prepare(
      "SELECT channel_id AS c, parent_channel_id AS p FROM guild_messages",
    ).first<{ c: string; p: string }>();
    expect(row).toEqual({ c: "t9", p: "c1" });
  });

  it.each([
    ["the flag is unset", undefined, {}],
    ["the flag names another guild", "g2", {}],
    ["the channel is not public", "on", { publicChannelIds: ["other"] }],
    ["the Runtime did not say what is public", "on", { publicChannelIds: undefined }],
  ])("stores nothing when %s", async (_name, flag, overrides) => {
    const e = env(flag);
    await generate(e, req(overrides));
    expect(await stored(e)).toBe(0);
  });

  it("stores nothing in a DM", async () => {
    const e = env("on");
    await generate(
      e,
      req({
        scopeId: "dm",
        containerId: "discord:@me:9",
        channelId: "9",
        publicChannelIds: undefined,
      }),
    );
    expect(await stored(e)).toBe(0);
  });

  it("stores nothing for a channel off the guild's allowlist", async () => {
    const e = env("on");
    await e.DB.prepare(
      "INSERT INTO guild_config (guild_id, enabled, allow_channels_json) VALUES ('g1', 1, '[\"c2\"]')",
    ).run();
    await generate(e, req());
    expect(await stored(e)).toBe(0);
  });
});
