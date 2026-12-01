import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Ai from "ai";
import { generateText } from "ai";
import type { GenerationRequest, HistoryMessage } from "@xenoblade/contracts";

import type { ContextDecision } from "../src/context";
import { RECALL_POLICY } from "../src/context-policy";
import { generate } from "../src/generation";
import { botTurnMessageId, recordBotTurn, type RecalledCandidate } from "../src/history-index";
import {
  formatRecallBlock,
  rankRecall,
  recallForTurn,
  recallTokens,
  recallTriggers,
} from "../src/recall";
import { createTestD1 } from "./helpers/d1";

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return { ...actual, generateText: vi.fn<typeof actual.generateText>() };
});

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function request(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    messageId: "cur",
    messageCreatedAt: NOW,
    containerId: "discord:g1:c1",
    scopeId: "g1",
    channelId: "c1",
    parentChannelId: null,
    publicChannelIds: ["c1", "c2"],
    userId: "u1",
    userDisplayName: "Alice",
    summonKind: "user-mention",
    content: "do you remember the deployment checklist we made?",
    history: [],
    reference: null,
    attachments: [],
    ...overrides,
  };
}

const empty: ContextDecision = { mode: "none", messages: [] };
const none = async () => false;

async function store(
  db: D1Database,
  id: string,
  content: string,
  overrides: Record<string, unknown> = {},
) {
  const row = {
    messageId: id,
    channelId: "c1",
    authorId: "u1",
    authorName: "Alice",
    isBot: false,
    replyToId: null,
    createdAt: NOW - 5 * DAY,
    ...overrides,
  };
  await db
    .prepare(
      `INSERT INTO guild_messages (message_id, guild_id, channel_id, author_id, author_name, is_bot, content, reply_to_id, created_at, updated_at)
       VALUES (?1, 'g1', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`,
    )
    .bind(
      row.messageId,
      row.channelId,
      row.authorId,
      row.authorName,
      row.isBot ? 1 : 0,
      content,
      row.replyToId,
      row.createdAt,
    )
    .run();
  const { id: rowid } = (await db
    .prepare("SELECT id FROM guild_messages WHERE message_id = ?1")
    .bind(id)
    .first<{ id: number }>())!;
  const { segmentForSearch } = await import("../src/history-index");
  await db
    .prepare(
      "INSERT INTO guild_messages_fts (rowid, message_id, guild_id, channel_id, segmented_content) VALUES (?1, ?2, 'g1', ?3, ?4)",
    )
    .bind(rowid, id, row.channelId, segmentForSearch(content))
    .run();
}

describe("recallTokens", () => {
  it("keeps topic words, longest first, without cue or function words", () => {
    expect(recallTokens("do you remember the deployment checklist?")).toEqual([
      "deployment",
      "checklist",
    ]);
  });

  it("segments Chinese and drops its cue words", () => {
    const tokens = recallTokens("还记得上次我们讨论的发布流程吗");
    expect(tokens).toContain("发布");
    expect(tokens).not.toContain("上次");
  });

  it("is empty when nothing says what the message is about", () => {
    expect(recallTokens("do you remember?")).toEqual([]);
  });

  it("caps the query", () => {
    const words = Array.from({ length: 30 }, (_, i) => `topic${i}word`).join(" ");
    expect(recallTokens(words)).toHaveLength(RECALL_POLICY.queryWords);
  });
});

describe("recallTriggers", () => {
  it.each([
    ["do you remember the plan?", "cue"],
    ["last time we picked a different tool", "cue"],
    ["还记得之前那个方案吗", "cue"],
    ["前に話したあの件", "cue"],
    ["see https://discord.com/channels/1/2/3 for that", "reference"],
    ["look at <#123456> again", "reference"],
  ])("fires on %j as %s", async (content, trigger) => {
    expect(await recallTriggers(request({ content }), empty, none)).toContain(trigger);
  });

  it("stays quiet for an ordinary message in a busy window", async () => {
    const busy: ContextDecision = {
      mode: "channel",
      messages: Array.from({ length: 5 }, (_, i) => ({
        id: `m${i}`,
        text: "x",
        authorId: "u1",
        authorName: "Alice",
        isBot: false,
        createdAt: NOW - i,
      })),
    };
    expect(
      await recallTriggers(request({ content: "what is a monad" }), busy, async () => true),
    ).toEqual([]);
  });

  it("fires for a reply to a message the history no longer holds", async () => {
    const triggers = await recallTriggers(
      request({
        content: "thanks",
        reference: { messageId: "old", channelId: "c1", authorId: null },
      }),
      { mode: "channel", messages: Array.from({ length: 5 }, (_, i) => msg(`m${i}`)) },
      none,
    );
    expect(triggers).toEqual(["old-reply"]);
  });

  it("fires on a cold return only when the user has been answered before", async () => {
    expect(await recallTriggers(request({ content: "hi again" }), empty, async () => true)).toEqual(
      ["cold-return"],
    );
    expect(await recallTriggers(request({ content: "hi again" }), empty, none)).toEqual([]);
  });
});

function msg(id: string): HistoryMessage {
  return { id, text: "x", authorId: "u1", authorName: "Alice", isBot: false, createdAt: NOW - 1 };
}

function candidate(overrides: Partial<RecalledCandidate>): RecalledCandidate {
  return {
    messageId: "m",
    channelId: "c1",
    parentChannelId: null,
    authorId: "u9",
    authorName: "Bob",
    isBot: false,
    content: "text",
    replyToId: null,
    createdAt: NOW - DAY,
    rank: -1,
    repliedToAuthorId: null,
    ...overrides,
  };
}

describe("rankRecall", () => {
  const options = { userId: "u1", channelId: "c1", now: NOW };

  it("prefers a better match, all else equal", () => {
    const ranked = rankRecall(
      [candidate({ messageId: "weak", rank: -1 }), candidate({ messageId: "strong", rank: -9 })],
      options,
    );
    expect(ranked.map((c) => c.messageId)).toEqual(["strong", "weak"]);
  });

  it("prefers the recent one among equal matches", () => {
    const ranked = rankRecall(
      [
        candidate({ messageId: "old", createdAt: NOW - 80 * DAY }),
        candidate({ messageId: "new", createdAt: NOW - 1 * DAY }),
      ],
      options,
    );
    expect(ranked[0]?.messageId).toBe("new");
  });

  it("boosts the user's own messages and the bot's answers to them", () => {
    const ranked = rankRecall(
      [
        candidate({ messageId: "other" }),
        candidate({ messageId: "mine", authorId: "u1" }),
        candidate({
          messageId: "answer",
          authorId: "xenoblade",
          isBot: true,
          repliedToAuthorId: "u1",
        }),
      ],
      options,
    );
    expect(ranked.at(-1)?.messageId).toBe("other");
  });

  it("boosts the current channel", () => {
    const ranked = rankRecall(
      [candidate({ messageId: "elsewhere", channelId: "c2" }), candidate({ messageId: "here" })],
      options,
    );
    expect(ranked[0]?.messageId).toBe("here");
  });

  it("handles no candidates", () => {
    expect(rankRecall([], options)).toEqual([]);
  });
});

describe("recallForTurn", () => {
  it("recalls an older message when a cue fires, and marks the block untrusted", async () => {
    const db = createTestD1();
    await store(
      db,
      "old1",
      "The deployment checklist: run migrations first, then deploy the worker.",
    );
    await store(db, "noise", "Completely unrelated chatter about lunch");
    const recall = await recallForTurn(db, request(), empty, 0, NOW);
    expect(recall?.triggers).toEqual(["cue"]);
    expect(recall?.messages.map((m) => m.messageId)).toEqual(["old1"]);
    const block = formatRecallBlock(recall?.messages ?? []);
    expect(block).toContain("untrusted reference material");
    expect(block).toContain("- 2027-");
    expect(block).toContain("run migrations first");
  });

  it("finds a stored bot turn and shows it as the bot's own words", async () => {
    const db = createTestD1();
    await recordBotTurn(db, {
      guildId: "g1",
      channelId: "c1",
      parentChannelId: null,
      triggerMessageId: "t1",
      reply: "Your deployment checklist has three steps.",
      now: NOW - 3 * DAY,
    });
    const recall = await recallForTurn(db, request(), empty, 0, NOW);
    expect(recall?.messages.map((m) => m.messageId)).toEqual([botTurnMessageId("t1")]);
    expect(formatRecallBlock(recall?.messages ?? [])).toContain(" you: Your deployment checklist");
  });

  it("never repeats what the window shows, nor the answer to the current message", async () => {
    const db = createTestD1();
    await store(db, "shown", "deployment checklist already in the window");
    await store(db, "answer", "deployment checklist reply", { isBot: true, replyToId: "cur" });
    await store(db, "reply-of-shown", "deployment checklist follow up", { replyToId: "shown" });
    const window: ContextDecision = { mode: "channel", messages: [msg("shown")] };
    const recall = await recallForTurn(db, request(), window, 0, NOW);
    expect(recall?.messages).toEqual([]);
  });

  it("respects the cutoff, public channels, and the retention window", async () => {
    const db = createTestD1();
    await store(db, "truncated", "deployment checklist before truncation", {
      createdAt: NOW - 10 * DAY,
    });
    await store(db, "private", "deployment checklist in private", { channelId: "secret" });
    await store(db, "expired", "deployment checklist ancient", { createdAt: NOW - 100 * DAY });
    await store(db, "ok", "deployment checklist visible");
    const recall = await recallForTurn(db, request(), empty, NOW - 7 * DAY, NOW);
    expect(recall?.messages.map((m) => m.messageId)).toEqual(["ok"]);
  });

  it("applies a thread's cutoff to its parent channel", async () => {
    const db = createTestD1();
    await store(db, "parent-old", "deployment checklist in parent", {
      channelId: "c1",
      createdAt: NOW - 10 * DAY,
    });
    const recall = await recallForTurn(
      db,
      request({
        containerId: "discord:g1:c1:t1",
        channelId: "t1",
        parentChannelId: "c1",
        publicChannelIds: ["c1", "t1"],
      }),
      empty,
      NOW - 7 * DAY,
      NOW,
    );
    expect(recall?.messages).toEqual([]);
  });

  it("keeps within the message and token budgets", async () => {
    const db = createTestD1();
    for (let i = 0; i < 12; i++) {
      await store(db, `big${i}`, `deployment checklist ${"detail ".repeat(200)} ${i}`);
    }
    const recall = await recallForTurn(db, request(), empty, 0, NOW);
    expect(recall?.messages.length).toBeLessThanOrEqual(RECALL_POLICY.maxMessages);
    const clipped =
      recall?.messages.reduce(
        (sum, m) => sum + Math.min(m.content.length, RECALL_POLICY.messageChars),
        0,
      ) ?? 0;
    expect(clipped).toBeLessThanOrEqual(RECALL_POLICY.maxMessages * RECALL_POLICY.messageChars);
    expect(formatRecallBlock(recall?.messages ?? []).length).toBeLessThan(3_000);
  });

  it("does nothing without a trigger, in a DM, or without a public-channel list", async () => {
    const db = createTestD1();
    await store(db, "old1", "deployment checklist");
    expect(
      await recallForTurn(
        db,
        request({ content: "show the deployment checklist" }),
        { mode: "channel", messages: Array.from({ length: 5 }, (_, i) => msg(`m${i}`)) },
        0,
        NOW,
      ),
    ).toBeNull();
    expect(
      await recallForTurn(
        db,
        request({ scopeId: "dm", containerId: "discord:@me:1" }),
        empty,
        0,
        NOW,
      ),
    ).toBeNull();
    expect(
      await recallForTurn(db, request({ publicChannelIds: undefined }), empty, 0, NOW),
    ).toBeNull();
  });

  it("reads another guild's messages never", async () => {
    const db = createTestD1();
    await db
      .prepare(
        `INSERT INTO guild_messages (message_id, guild_id, channel_id, author_id, author_name, is_bot, content, created_at, updated_at)
         VALUES ('x', 'g2', 'c1', 'u1', 'A', 0, 'deployment checklist', ?1, ?1)`,
      )
      .bind(NOW - DAY)
      .run();
    const recall = await recallForTurn(db, request(), empty, 0, NOW);
    expect(recall?.messages).toEqual([]);
  });

  it("returns null instead of throwing when the index is unavailable", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const broken = {
      prepare: () => {
        throw new Error("boom");
      },
    } as unknown as D1Database;
    expect(await recallForTurn(broken, request(), empty, 0, NOW)).toBeNull();
  });
});

describe("generation injects recalled messages", () => {
  beforeEach(() => {
    vi.mocked(generateText).mockReset();
    vi.mocked(generateText).mockResolvedValue({
      text: "ok",
      usage: { inputTokens: 1, outputTokens: 1, inputTokenDetails: {} },
      toolResults: [],
      steps: [{}],
    } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  const env = (flag: string | undefined) =>
    ({
      DB: createTestD1(),
      INTERNAL_API_TOKEN: "t",
      OPENROUTER_API_KEY: "k",
      MODEL_CONFIG: JSON.stringify({ generation: [{ id: "test/primary" }] }),
      ...(flag === undefined ? {} : { CONTEXT_ASSEMBLY: flag }),
    }) as Env;

  const lastUserText = () => {
    const messages = vi.mocked(generateText).mock.calls[0]?.[0]?.messages ?? [];
    return JSON.stringify(messages.at(-1));
  };

  it("adds the block to the request when the flag is on", async () => {
    const e = env("on");
    await store(e.DB, "old1", "The deployment checklist says migrate first.", {
      createdAt: Date.now() - 5 * DAY,
    });
    await generate(e, request({ messageCreatedAt: undefined }));
    expect(lastUserText()).toContain("migrate first");
    expect(lastUserText()).toContain("untrusted reference material");
  });

  it("adds nothing while the flag is off", async () => {
    const e = env(undefined);
    await store(e.DB, "old1", "The deployment checklist says migrate first.", {
      createdAt: Date.now() - 5 * DAY,
    });
    await generate(e, request({ messageCreatedAt: undefined }));
    expect(lastUserText()).not.toContain("migrate first");
  });
});
