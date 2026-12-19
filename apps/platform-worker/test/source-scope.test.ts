import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolExecutionOptions, ToolSet } from "ai";
import {
  POLICY_CHANNELS,
  SOURCE_POLICY_GUILD_ID,
  type GenerationRequest,
  type IndexedMessageUpsert,
} from "@xenoblade/contracts";

import { assembleContext } from "../src/context";
import { handleMessageIngest } from "../src/history-index";
import { formatSourceScopeBlock } from "../src/prompt";
import { recallForTurn } from "../src/recall";
import { canRequestReadChannel, readableSourceChannelIds } from "../src/source-scope";
import { createFirstPartyTools } from "../src/tools";
import { createTestD1 } from "./helpers/d1";
import { TEST_SESSION_ID } from "./helpers/session";

const GUILD = SOURCE_POLICY_GUILD_ID;
const { adminTest, outlaws, chat, verifiedChat, frontierNews } = POLICY_CHANNELS;
const SETTINGS = "1574753811908661368";
const CHAT_THREAD = "1800000000000000001";
const OUTLAWS_THREAD = "1800000000000000002";
const ALL_CHANNELS = [adminTest, outlaws, chat, verifiedChat, frontierNews, SETTINGS];

/** What the Runtime's channel cache resolves for each reply channel: the channels and threads it may read. */
const RUNTIME_SOURCES: Record<string, string[]> = {
  [chat]: [chat, CHAT_THREAD],
  [verifiedChat]: [verifiedChat, chat, CHAT_THREAD],
  [outlaws]: [outlaws, OUTLAWS_THREAD, chat, CHAT_THREAD, verifiedChat, SETTINGS, frontierNews],
  [adminTest]: [...ALL_CHANNELS, CHAT_THREAD, OUTLAWS_THREAD],
};

const EXECUTION: ToolExecutionOptions<Record<string, unknown>> = {
  toolCallId: "call-1",
  messages: [],
  context: {},
};

function requestIn(
  channelId: string,
  overrides: Partial<GenerationRequest> = {},
): GenerationRequest {
  return {
    messageId: "trigger",
    messageCreatedAt: Date.now(),
    containerId: `discord:${GUILD}:${channelId}`,
    scopeId: GUILD,
    channelId,
    parentChannelId: null,
    // Every channel counts as public here, so only the source policy tells them apart.
    publicChannelIds: [...ALL_CHANNELS, CHAT_THREAD, OUTLAWS_THREAD],
    ...(RUNTIME_SOURCES[channelId] === undefined
      ? {}
      : { sourceChannelIds: RUNTIME_SOURCES[channelId] }),
    userId: "u1",
    userDisplayName: "User",
    summonKind: "user-mention",
    content: "secret plan",
    history: [],
    reference: null,
    attachments: [],
    ...overrides,
  };
}

function stored(
  messageId: string,
  channelId: string,
  parentChannelId: string | null = null,
): IndexedMessageUpsert {
  const at = Date.now() - 60 * 60_000;
  return {
    messageId,
    channelId,
    parentChannelId,
    authorId: "u2",
    authorName: "Bob",
    isBot: false,
    content: `the secret plan from ${messageId}`,
    replyToId: null,
    createdAt: at,
    updatedAt: at,
  };
}

/** One message in each channel, and one in a thread of 闲聊 and of 法外狂徒. */
async function seeded(): Promise<D1Database> {
  const db = createTestD1();
  await handleMessageIngest(db, {
    guildId: GUILD,
    upserts: [
      stored("in-admin-test", adminTest),
      stored("in-outlaws", outlaws),
      stored("in-chat", chat),
      stored("in-verified-chat", verifiedChat),
      stored("in-frontier-news", frontierNews),
      stored("in-settings", SETTINGS),
      stored("in-chat-thread", CHAT_THREAD, chat),
      stored("in-outlaws-thread", OUTLAWS_THREAD, outlaws),
    ],
    deletes: [],
  });
  return db;
}

function toolsFor(db: D1Database, req: GenerationRequest): ToolSet {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test env: unread fields are omitted
  return createFirstPartyTools({ DB: db } as Env, req, 0, TEST_SESSION_ID);
}

async function run(tools: ToolSet, name: string, input: unknown): Promise<unknown> {
  const tool = tools[name];
  if (tool?.execute === undefined) throw new Error(`${name} has no execute`);
  return tool.execute(input, EXECUTION);
}

async function searchIds(db: D1Database, req: GenerationRequest): Promise<string[]> {
  const output = (await run(toolsFor(db, req), "search_chat_history", {
    query: "secret plan",
    limit: 25,
  })) as { messages: Array<{ messageId: string }> };
  return output.messages.map((m) => m.messageId).toSorted();
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("search_chat_history under the source policy", () => {
  it("in 闲聊 finds 闲聊 and its threads only", async () => {
    expect(await searchIds(await seeded(), requestIn(chat))).toEqual(["in-chat", "in-chat-thread"]);
  });

  it("in 实名闲聊 finds itself and 闲聊, never 法外狂徒 or 管理测试", async () => {
    expect(await searchIds(await seeded(), requestIn(verifiedChat))).toEqual([
      "in-chat",
      "in-chat-thread",
      "in-verified-chat",
    ]);
  });

  it("in 法外狂徒 finds itself, the 聊天 category, and 前沿资讯, never 管理测试", async () => {
    expect(await searchIds(await seeded(), requestIn(outlaws))).toEqual([
      "in-chat",
      "in-chat-thread",
      "in-frontier-news",
      "in-outlaws",
      "in-outlaws-thread",
      "in-settings",
      "in-verified-chat",
    ]);
  });

  it("in 管理测试 finds every channel", async () => {
    expect(await searchIds(await seeded(), requestIn(adminTest))).toHaveLength(8);
  });

  it("in a thread of 法外狂徒 reads as 法外狂徒 does", async () => {
    const req = requestIn(OUTLAWS_THREAD, {
      parentChannelId: outlaws,
      sourceChannelIds: RUNTIME_SOURCES[outlaws] ?? [],
    });
    expect(await searchIds(await seeded(), req)).not.toContain("in-admin-test");
    expect(await searchIds(await seeded(), req)).toContain("in-verified-chat");
  });

  it("in any other channel finds that channel only", async () => {
    expect(await searchIds(await seeded(), requestIn(frontierNews))).toEqual(["in-frontier-news"]);
  });

  it("falls back to the channels the policy names when the Runtime sends no list", async () => {
    const req = requestIn(outlaws);
    delete req.sourceChannelIds;
    expect(await searchIds(await seeded(), req)).toEqual([
      "in-frontier-news",
      "in-outlaws",
      "in-outlaws-thread",
    ]);
  });
});

describe("the other history tools under the source policy", () => {
  it("get_recent_messages says a channel out of scope is not accessible", async () => {
    const tools = toolsFor(await seeded(), requestIn(chat));
    expect(await run(tools, "get_recent_messages", { channel_id: outlaws })).toEqual({
      error: "channel_not_accessible",
    });
    expect(await run(tools, "get_recent_messages", { channel_id: adminTest })).toEqual({
      error: "channel_not_accessible",
    });
  });

  it("get_recent_messages reads a thread of a readable channel", async () => {
    const tools = toolsFor(await seeded(), requestIn(verifiedChat));
    const output = (await run(tools, "get_recent_messages", { channel_id: CHAT_THREAD })) as {
      messages: Array<{ messageId: string }>;
    };
    expect(output.messages.map((m) => m.messageId)).toEqual(["in-chat-thread"]);
  });

  it("get_message_context does not expand a message of a channel out of scope", async () => {
    const tools = toolsFor(await seeded(), requestIn(chat));
    expect(await run(tools, "get_message_context", { message_id: "in-outlaws" })).toEqual({
      error: "message_not_found",
    });
    expect(await run(tools, "get_message_context", { message_id: "in-verified-chat" })).toEqual({
      error: "message_not_found",
    });
  });

  it("search_chat_history with a channel out of scope says it is not accessible", async () => {
    const tools = toolsFor(await seeded(), requestIn(verifiedChat));
    expect(
      await run(tools, "search_chat_history", { query: "secret plan", channel_id: outlaws }),
    ).toEqual({ error: "channel_not_accessible" });
  });
});

describe("context assembly and recall under the source policy", () => {
  it("does not pin a replied-to message of a channel out of scope", async () => {
    const db = await seeded();
    const req = requestIn(chat, {
      reference: { messageId: "in-outlaws", channelId: outlaws, authorId: "u2" },
    });
    const decision = await assembleContext(db, req, 0);
    expect(decision.messages.map((m) => m.id)).toEqual([]);

    const allowed = requestIn(outlaws, {
      reference: { messageId: "in-chat", channelId: chat, authorId: "u2" },
    });
    expect((await assembleContext(db, allowed, 0)).messages.map((m) => m.id)).toEqual(["in-chat"]);
  });

  it("recalls nothing from a channel out of scope", async () => {
    const db = await seeded();
    const req = requestIn(chat, { content: "还记得之前的 secret plan 吗" });
    const recalled = await recallForTurn(db, req, { mode: "none", messages: [] }, 0, Date.now());
    const ids = (recalled?.messages ?? []).map((m) => m.messageId);
    expect(ids).not.toContain("in-outlaws");
    expect(ids).not.toContain("in-verified-chat");
    expect(ids).not.toContain("in-admin-test");
    expect(ids).toContain("in-chat");
  });
});

const link = (channelId: string, guildId = GUILD) =>
  `https://discord.com/channels/${guildId}/${channelId}/1900000000000000000`;

describe("message links", () => {
  it("a link to a 法外狂徒 message pasted in 闲聊 is named not accessible", () => {
    const block = formatSourceScopeBlock(requestIn(chat, { content: `看看 ${link(outlaws)}` }));
    expect(block).toContain("[Context scope]");
    expect(block).toContain(`Not accessible from this channel`);
    expect(block).toContain(link(outlaws));
  });

  it("a link 实名闲聊 may follow is not flagged", () => {
    const block = formatSourceScopeBlock(requestIn(verifiedChat, { content: link(chat) }));
    expect(block).not.toContain("Not accessible");
  });

  it("a link into another guild is not accessible", () => {
    const block = formatSourceScopeBlock(requestIn(adminTest, { content: link(chat, "1") }));
    expect(block).toContain(link(chat, "1"));
  });

  it("管理测试 is told it may draw on the whole server", () => {
    expect(formatSourceScopeBlock(requestIn(adminTest))).toContain("every channel of this server");
  });

  it("a DM gets no scope note", () => {
    expect(formatSourceScopeBlock(requestIn("dm-1", { scopeId: "dm" }))).toBe("");
  });
});

describe("canRequestReadChannel", () => {
  it("follows the policy for audio and attachment lookups", () => {
    expect(canRequestReadChannel(requestIn(chat), outlaws)).toBe(false);
    expect(canRequestReadChannel(requestIn(chat), CHAT_THREAD)).toBe(true);
    expect(canRequestReadChannel(requestIn(verifiedChat), chat)).toBe(true);
    expect(canRequestReadChannel(requestIn(adminTest), outlaws)).toBe(true);
  });

  it("is guild-wide for 管理测试 only", () => {
    expect(readableSourceChannelIds(requestIn(adminTest))).toBeUndefined();
    expect(readableSourceChannelIds(requestIn(chat))).toEqual([chat, CHAT_THREAD]);
  });
});
