import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolExecutionOptions } from "ai";
import { POLICY_CHANNELS, SOURCE_POLICY_GUILD_ID, type MemoryWhere } from "@xenoblade/contracts";

import { getGuildMemory, getUserMemory, setGuildMemory, setUserMemory } from "../src/db";
import { handleGuildMemoryApply, handleMemory } from "../src/memory";
import { memoryReadFilter, memorySourceOf } from "../src/memory-scope";
import { createMemoryTools } from "../src/tools/memory-tools";
import { createTestD1 } from "./helpers/d1";

const GUILD = SOURCE_POLICY_GUILD_ID;
const { adminTest, outlaws, chat, verifiedChat, frontierNews } = POLICY_CHANNELS;
const SETTINGS = "1574753811908661368";
const CHAT_THREAD = "1800000000000000001";
const OUTLAWS_THREAD = "1800000000000000002";
const OTHER = "1900000000000000009";

/** The Runtime's resolution of the policy for each reply channel, as #58 sends it. */
const RUNTIME_SOURCES: Record<string, string[]> = {
  [chat]: [chat, CHAT_THREAD],
  [verifiedChat]: [verifiedChat, chat, CHAT_THREAD],
  [outlaws]: [outlaws, OUTLAWS_THREAD, chat, CHAT_THREAD, verifiedChat, SETTINGS, frontierNews],
  [adminTest]: [adminTest, outlaws, chat, verifiedChat, frontierNews, SETTINGS],
};

function inChannel(channelId: string, parentChannelId: string | null = null): MemoryWhere {
  const base = parentChannelId ?? channelId;
  return {
    scopeId: GUILD,
    channelId,
    parentChannelId,
    ...(RUNTIME_SOURCES[base] === undefined ? {} : { sourceChannelIds: RUNTIME_SOURCES[base] }),
  };
}

const SOURCES = {
  adminTest,
  outlaws,
  chat,
  verifiedChat,
  frontierNews,
  settings: SETTINGS,
  other: OTHER,
};
type Source = keyof typeof SOURCES | "legacy";

/** Which entries a reply in each channel reads: the owner's policy, plus legacy rows in 管理测试 only. */
const VISIBLE: Record<string, Source[]> = {
  adminTest: [
    "adminTest",
    "outlaws",
    "chat",
    "verifiedChat",
    "frontierNews",
    "settings",
    "other",
    "legacy",
  ],
  outlaws: ["outlaws", "chat", "verifiedChat", "frontierNews", "settings"],
  verifiedChat: ["verifiedChat", "chat"],
  chat: ["chat"],
  frontierNews: ["frontierNews"],
  settings: ["settings"],
  other: ["other"],
};

/** One personal and one shared entry written in each channel, plus an untagged legacy pair. */
async function seeded(): Promise<D1Database> {
  const db = createTestD1();
  for (const [name, channelId] of Object.entries(SOURCES)) {
    const source = memorySourceOf(inChannel(channelId));
    await setUserMemory(db, { userId: "u1", category: "fact", key: name, value: name, source });
    await setGuildMemory(db, {
      guildId: GUILD,
      category: "fact",
      key: name,
      value: name,
      now: 1,
      source,
    });
  }
  await setUserMemory(db, {
    userId: "u1",
    category: "fact",
    key: "legacy",
    value: "legacy",
    source: null,
  });
  await setGuildMemory(db, {
    guildId: GUILD,
    category: "fact",
    key: "legacy",
    value: "legacy",
    now: 1,
    source: null,
  });
  return db;
}

const keys = (entries: Array<{ key: string }>) => entries.map((entry) => entry.key).toSorted();

const EXECUTION: ToolExecutionOptions<Record<string, unknown>> = {
  toolCallId: "call-1",
  messages: [],
  context: {},
};

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("memory reads, channel by channel", () => {
  for (const [reply, visible] of Object.entries(VISIBLE)) {
    it(`a reply in ${reply} reads ${visible.join(", ")}`, async () => {
      const db = await seeded();
      const readable = memoryReadFilter(inChannel(SOURCES[reply as keyof typeof SOURCES]));
      expect(keys(await getUserMemory(db, "u1", readable))).toEqual(visible.toSorted());
      expect(keys(await getGuildMemory(db, GUILD, readable))).toEqual(visible.toSorted());
    });
  }

  it("a thread reads what its parent channel reads", async () => {
    const db = await seeded();
    const readable = memoryReadFilter(inChannel(CHAT_THREAD, chat));
    expect(keys(await getUserMemory(db, "u1", readable))).toEqual(["chat"]);
  });

  it("a DM reads only what was written in that DM", async () => {
    const db = await seeded();
    const dm: MemoryWhere = { scopeId: "dm", channelId: "42" };
    await setUserMemory(db, {
      userId: "u1",
      category: "fact",
      key: "dm",
      value: "dm",
      source: memorySourceOf(dm),
    });
    expect(keys(await getUserMemory(db, "u1", memoryReadFilter(dm)))).toEqual(["dm"]);
    expect(keys(await getUserMemory(db, "u1", memoryReadFilter(inChannel(chat))))).toEqual([
      "chat",
    ]);
  });

  it("another guild reads none of this guild's entries", async () => {
    const db = await seeded();
    const readable = memoryReadFilter({ scopeId: "g2", channelId: chat });
    expect(await getUserMemory(db, "u1", readable)).toEqual([]);
  });

  it("no channel, or a malformed one, reads nothing", async () => {
    const db = await seeded();
    expect(await getUserMemory(db, "u1", memoryReadFilter(undefined))).toEqual([]);
    const malformed = { scopeId: GUILD, channelId: 42 } as unknown as MemoryWhere;
    expect(await getUserMemory(db, "u1", memoryReadFilter(malformed))).toEqual([]);
  });
});

describe("memory writes are tagged with their channel", () => {
  async function sourceOf(db: D1Database, table: string, key: string) {
    return db
      .prepare(
        `SELECT source_scope AS scope, source_channel_id AS channel FROM ${table} WHERE key = ?1`,
      )
      .bind(key)
      .first<{ scope: string | null; channel: string | null }>();
  }

  it("memory_save in a thread of 法外狂徒 tags 法外狂徒, and 闲聊 never sees it", async () => {
    const db = createTestD1();
    const tools = createMemoryTools({
      db,
      userId: "u1",
      scopeId: GUILD,
      where: inChannel(OUTLAWS_THREAD, outlaws),
    });
    await tools.memory_save?.execute?.({ scope: "user", key: "plan", value: "secret" }, EXECUTION);
    expect(await sourceOf(db, "user_memory", "plan")).toEqual({ scope: GUILD, channel: outlaws });

    const inChat = createMemoryTools({ db, userId: "u1", scopeId: GUILD, where: inChannel(chat) });
    expect(await inChat.memory_list?.execute?.({ scope: "user" }, EXECUTION)).toEqual({
      status: "ok",
      memories: [],
    });
  });

  it("a /preference set tags the command's channel", async () => {
    const db = createTestD1();
    await handleMemory(db, {
      op: "set",
      userId: "u1",
      category: "preference",
      key: "tone",
      value: "brief",
      where: inChannel(verifiedChat),
    });
    expect(await sourceOf(db, "user_memory", "tone")).toEqual({
      scope: GUILD,
      channel: verifiedChat,
    });
  });

  it("a confirmed guild memory card tags the card's channel, a thread's parent", async () => {
    const db = createTestD1();
    await handleGuildMemoryApply(db, {
      proposals: [
        {
          id: "p1",
          scope: "guild",
          guildId: GUILD,
          action: "save",
          category: "fact",
          key: "rule",
          value: "x",
        },
      ],
      updatedBy: "u1",
      where: inChannel(CHAT_THREAD, chat),
    });
    expect(await sourceOf(db, "guild_memory", "rule")).toEqual({ scope: GUILD, channel: chat });
  });

  it("an update moves the tag to where the new value was written", async () => {
    const db = createTestD1();
    await setUserMemory(db, {
      userId: "u1",
      category: "fact",
      key: "k",
      value: "old",
      source: memorySourceOf(inChannel(outlaws)),
    });
    await setUserMemory(db, {
      userId: "u1",
      category: "fact",
      key: "k",
      value: "new",
      source: memorySourceOf(inChannel(chat)),
    });
    expect(await sourceOf(db, "user_memory", "k")).toEqual({ scope: GUILD, channel: chat });
  });
});

describe("memory deletes and the control plane", () => {
  it("memory_delete in 闲聊 cannot reach, or reveal, an entry from 法外狂徒", async () => {
    const db = await seeded();
    const tools = createMemoryTools({ db, userId: "u1", scopeId: GUILD, where: inChannel(chat) });
    expect(
      await tools.memory_delete?.execute?.({ scope: "user", key: "outlaws" }, EXECUTION),
    ).toMatchObject({
      status: "not_found",
    });
    const all = memoryReadFilter(inChannel(adminTest));
    expect(keys(await getUserMemory(db, "u1", all))).toContain("outlaws");
  });

  it("a guild memory delete confirmed in 闲聊 leaves 法外狂徒's entry", async () => {
    const db = await seeded();
    const response = await handleGuildMemoryApply(db, {
      proposals: [{ id: "p1", scope: "guild", guildId: GUILD, action: "delete", key: "outlaws" }],
      updatedBy: "u1",
      where: inChannel(chat),
    });
    expect(response).toEqual({
      status: "ok",
      results: [{ id: "p1", ok: true, code: "not_found" }],
    });
  });

  it("/memory show in 闲聊 lists 闲聊's entries only; /memory clear removes them all", async () => {
    const db = await seeded();
    const shown = await handleMemory(db, { op: "get", userId: "u1", where: inChannel(chat) });
    expect(shown.status === "ok" && keys(shown.memories)).toEqual(["chat"]);

    const cleared = await handleMemory(db, { op: "clear", userId: "u1", where: inChannel(chat) });
    expect(cleared).toEqual({ status: "ok", memories: [] });
    expect(await getUserMemory(db, "u1", memoryReadFilter(inChannel(adminTest)))).toEqual([]);
  });
});
