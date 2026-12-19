import { describe, expect, it, vi } from "vitest";
import { POLICY_CHANNELS, SOURCE_POLICY_GUILD_ID } from "@xenoblade/contracts";

import { executeDiscordReads, type AdminDiscordClient } from "../src/admin-executor";
import type { AdminRuntimeConfig } from "../src/env";
import {
  canReplyRead,
  memoryWhereOf,
  sourceChannelIdsFor,
  type ScopeChannel,
} from "../src/source-scope";

const GUILD = SOURCE_POLICY_GUILD_ID;
const { adminTest, outlaws, chat, verifiedChat, frontierNews } = POLICY_CHANNELS;
const CHAT_CATEGORY = "657892732789981202";
const UNDERWORLD = "1574758241785745530";
const BOT_SQUARE = "1574758245476597821";
const SETTINGS = "1574753811908661368";
const CHAT_THREAD = "1800000000000000001";
const OUTLAWS_THREAD = "1800000000000000002";

function channel(id: string, parentId: string | null, thread = false): ScopeChannel {
  return { id, parentId, isThread: () => thread };
}

const CACHE = new Map<string, ScopeChannel>(
  [
    channel(CHAT_CATEGORY, null),
    channel(UNDERWORLD, null),
    channel(BOT_SQUARE, null),
    channel(adminTest, UNDERWORLD),
    channel(outlaws, UNDERWORLD),
    channel(chat, CHAT_CATEGORY),
    channel(verifiedChat, CHAT_CATEGORY),
    channel(SETTINGS, CHAT_CATEGORY),
    channel(frontierNews, BOT_SQUARE),
    channel(CHAT_THREAD, chat, true),
    channel(OUTLAWS_THREAD, outlaws, true),
  ].map((c) => [c.id, c]),
);
const guild = { id: GUILD, channels: { cache: CACHE } };
const lookup = (id: string) => CACHE.get(id);
const reply = (channelId: string, threadParentId: string | null = null) => ({
  guildId: GUILD,
  channelId,
  threadParentId,
});

describe("sourceChannelIdsFor", () => {
  it("lists what 闲聊 may read: itself and its threads", () => {
    expect(sourceChannelIdsFor(guild, reply(chat))?.toSorted()).toEqual(
      [chat, CHAT_THREAD].toSorted(),
    );
  });

  it("lists what 实名闲聊 may read: itself and 闲聊", () => {
    expect(sourceChannelIdsFor(guild, reply(verifiedChat))?.toSorted()).toEqual(
      [verifiedChat, chat, CHAT_THREAD].toSorted(),
    );
  });

  it("lists what 法外狂徒 may read, resolving the 聊天 category from the cache", () => {
    expect(sourceChannelIdsFor(guild, reply(outlaws))?.toSorted()).toEqual(
      [outlaws, OUTLAWS_THREAD, chat, CHAT_THREAD, verifiedChat, SETTINGS, frontierNews].toSorted(),
    );
  });

  it("gives a thread its parent's list", () => {
    expect(sourceChannelIdsFor(guild, reply(CHAT_THREAD, chat))?.toSorted()).toEqual(
      [chat, CHAT_THREAD].toSorted(),
    );
  });

  it("is undefined in a DM", () => {
    expect(sourceChannelIdsFor(null, { guildId: null, channelId: "dm" })).toBeUndefined();
  });
});

describe("canReplyRead", () => {
  it("lets a thread of 闲聊 count as 闲聊 when 实名闲聊 reads it", () => {
    expect(canReplyRead(reply(verifiedChat), GUILD, CACHE.get(CHAT_THREAD)!, lookup)).toBe(true);
  });

  it("keeps 法外狂徒 and its threads from 闲聊", () => {
    expect(canReplyRead(reply(chat), GUILD, CACHE.get(outlaws)!, lookup)).toBe(false);
    expect(canReplyRead(reply(chat), GUILD, CACHE.get(OUTLAWS_THREAD)!, lookup)).toBe(false);
  });

  it("never reads across guilds", () => {
    expect(canReplyRead(reply(adminTest), "1", CACHE.get(chat)!, lookup)).toBe(false);
  });
});

describe("admin reads under the source policy", () => {
  const admin: AdminRuntimeConfig = { guildId: GUILD, ownerUserId: "200000000000000002" };
  const rest = { get: vi.fn<() => Promise<unknown[]>>(async () => []) };
  const client = {
    user: { id: "400000000000000004" },
    rest,
    guilds: { cache: { get: () => undefined } },
    channels: {
      cache: {
        get: (id: string) => (CACHE.has(id) ? { ...CACHE.get(id), guildId: GUILD } : undefined),
      },
      fetch: async () => null,
    },
  } as unknown as AdminDiscordClient;

  it("refuses message and pin reads of 管理测试 from a 法外狂徒 admin turn", async () => {
    rest.get.mockClear();
    const results = await executeDiscordReads(client, admin, reply(outlaws), [
      { id: "a", path: `/channels/${adminTest}/messages` },
      { id: "b", path: `/channels/${adminTest}/pins` },
      { id: "c", path: `/guilds/${GUILD}/messages/search` },
      { id: "d", path: `/channels/${chat}/messages` },
      { id: "e", path: `/channels/${adminTest}` },
    ]);
    expect(results.map((r) => [r.id, r.ok, r.error])).toEqual([
      ["a", false, "not_accessible_from_this_channel"],
      ["b", false, "not_accessible_from_this_channel"],
      ["c", false, "not_accessible_from_this_channel"],
      ["d", true, undefined],
      ["e", true, undefined],
    ]);
    expect(rest.get).toHaveBeenCalledTimes(2);
  });

  it("lets a 管理测试 admin turn read every channel's messages", async () => {
    const results = await executeDiscordReads(client, admin, reply(adminTest), [
      { id: "a", path: `/channels/${outlaws}/messages` },
      { id: "b", path: `/guilds/${GUILD}/messages/search` },
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
  });
});

describe("memoryWhereOf", () => {
  it("names a thread's parent and the parent's readable channels", () => {
    expect(
      memoryWhereOf({
        guildId: GUILD,
        guild,
        channelId: OUTLAWS_THREAD,
        channel: CACHE.get(OUTLAWS_THREAD) ?? null,
      }),
    ).toEqual({
      scopeId: GUILD,
      channelId: OUTLAWS_THREAD,
      parentChannelId: outlaws,
      sourceChannelIds: sourceChannelIdsFor(guild, reply(OUTLAWS_THREAD, outlaws)),
    });
  });

  it("scopes a DM command to that DM", () => {
    expect(memoryWhereOf({ guildId: null, guild: null, channelId: "dm-1", channel: null })).toEqual(
      { scopeId: "dm", channelId: "dm-1", parentChannelId: null },
    );
  });

  it("is undefined when Discord names no channel", () => {
    expect(
      memoryWhereOf({ guildId: GUILD, guild, channelId: null, channel: null }),
    ).toBeUndefined();
  });
});
