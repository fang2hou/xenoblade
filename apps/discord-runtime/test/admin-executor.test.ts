import { describe, expect, it, vi, type Mock } from "vitest";
import type { AdminActionPlan } from "@xenoblade/contracts";

import {
  buildAuditReason,
  executeAdminPlan,
  executeDiscordReads,
  type AdminDiscordClient,
} from "../src/admin-executor";
import type { AdminRuntimeConfig } from "../src/env";

const ADMIN: AdminRuntimeConfig = {
  guildId: "100000000000000001",
  ownerUserId: "200000000000000002",
};
const CATEGORY_ID = "100000000000000000";
const ADMIN_CHANNEL = "111111111111111111";
const ADMIN_THREAD = "111111111111111112";
const TARGET_CHANNEL = "222222222222222222";
const FOREIGN_CHANNEL = "999999999999999999";
const BOT_MANAGED_ROLE = "300000000000000003";
/** A turn that runs in the channel whose messages most reads ask for. */
const TARGET_REPLY = { guildId: ADMIN.guildId, channelId: TARGET_CHANNEL, threadParentId: null };

type RestFn = (...args: unknown[]) => Promise<unknown>;

function makeClient(nicknames: Record<string, string> = {}): {
  client: AdminDiscordClient;
  rest: {
    get: Mock<RestFn>;
    post: Mock<RestFn>;
    patch: Mock<RestFn>;
    put: Mock<RestFn>;
    delete: Mock<RestFn>;
  };
} {
  const rest = {
    get: vi.fn<RestFn>(async (route: unknown) => {
      if (route === "/invites/own-code") return { guild: { id: ADMIN.guildId } };
      if (route === "/invites/foreign-code") return { guild: { id: "777777777777777777" } };
      return { ok: true };
    }),
    post: vi.fn<RestFn>(async () => ({ id: "created" })),
    patch: vi.fn<RestFn>(async () => ({ id: "updated" })),
    put: vi.fn<RestFn>(async () => undefined),
    delete: vi.fn<RestFn>(async () => undefined),
  };
  const channelMap = new Map<string, { guildId?: string | null; parentId?: string | null }>([
    [CATEGORY_ID, { guildId: ADMIN.guildId, parentId: null }],
    [ADMIN_CHANNEL, { guildId: ADMIN.guildId, parentId: CATEGORY_ID }],
    [ADMIN_THREAD, { guildId: ADMIN.guildId, parentId: ADMIN_CHANNEL }],
    [TARGET_CHANNEL, { guildId: ADMIN.guildId, parentId: null }],
    [FOREIGN_CHANNEL, { guildId: "777777777777777777", parentId: null }],
  ]);
  const client: AdminDiscordClient = {
    user: { id: "400000000000000004" },
    rest: rest as unknown as AdminDiscordClient["rest"],
    guilds: {
      cache: {
        get: (id) =>
          id === ADMIN.guildId
            ? {
                roles: { botRoleFor: () => ({ id: BOT_MANAGED_ROLE }) },
                members: {
                  cache: new Map(),
                  fetch: async (options: unknown) => {
                    const ids = (options as { user: string[] }).user;
                    return new Map(
                      ids.flatMap((userId) =>
                        nicknames[userId] === undefined
                          ? []
                          : [[userId, { id: userId, displayName: nicknames[userId] }] as const],
                      ),
                    );
                  },
                } as never,
              }
            : undefined,
      },
    },
    channels: {
      cache: { get: (id) => channelMap.get(id) },
      fetch: async (id) => channelMap.get(id) ?? null,
    },
  };
  return { client, rest };
}

function makePlan(operations: AdminActionPlan["operations"]): AdminActionPlan {
  return {
    id: "12345678-aaaa-bbbb-cccc-1234567890ab",
    guildId: ADMIN.guildId,
    channelId: ADMIN_THREAD,
    ownerUserId: ADMIN.ownerUserId,
    summary: "test plan",
    operations,
    risk: operations.some((op) => op.risk === "high") ? "high" : "standard",
    payloadHash: "abc123",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
}

describe("executeDiscordReads", () => {
  it("runs guild-scoped GETs, blocks cross-guild resources, and trims oversized arrays", async () => {
    const { client, rest } = makeClient();
    rest.get.mockResolvedValueOnce(
      Array.from({ length: 400 }, (_, i) => ({ id: String(i), padding: "x".repeat(80) })),
    );

    const results = await executeDiscordReads(client, ADMIN, TARGET_REPLY, [
      { id: "r1", path: `/guilds/${ADMIN.guildId}/channels` },
      { id: "r2", path: `/channels/${FOREIGN_CHANNEL}` },
      { id: "r3", path: "/guilds/777777777777777777/roles" },
      { id: "r4", path: `/channels/${TARGET_CHANNEL}/pins` },
      { id: "r5", path: "/invites/foreign-code" },
    ]);

    expect(results[0]?.ok).toBe(true);
    expect(results[0]?.data).toMatchObject({ truncated: true, totalCount: 400 });
    expect(results[1]).toMatchObject({ ok: false, error: "channel_not_in_target_guild" });
    expect(results[2]).toMatchObject({ ok: false, error: "cross_guild_forbidden" });
    expect(results[3]?.ok).toBe(true);
    expect(results[4]).toMatchObject({ ok: false, error: "invite_not_in_target_guild" });
  });
});

function messagePage(from: number, count: number, minutesApart = 10) {
  return Array.from({ length: count }, (_, i) => {
    const n = from - i;
    return {
      id: String(900_000_000_000_000_000n + BigInt(n)),
      timestamp: new Date(
        Date.UTC(2026, 10, 30) - (1000 - n) * minutesApart * 60_000,
      ).toISOString(),
      content: `message ${n}`,
      author: { id: "5", username: "ann", global_name: "Ann" },
      attachments: [],
      embeds: [],
    };
  });
}

function messageBy(n: number, author: Record<string, string>, content: string) {
  const [base] = messagePage(n, 1);
  return { ...base, author, content };
}

describe("paged message reads", () => {
  const path = `/channels/${TARGET_CHANNEL}/messages`;

  it("follows before-cursors for several pages and answers one oldest-first transcript", async () => {
    const { client, rest } = makeClient();
    rest.get
      .mockResolvedValueOnce(messagePage(1000, 100))
      .mockResolvedValueOnce(messagePage(900, 100))
      .mockResolvedValueOnce(messagePage(800, 100));

    const [result] = await executeDiscordReads(client, ADMIN, TARGET_REPLY, [
      { id: "p", path, paging: { maxPages: 3 } },
    ]);

    expect(rest.get).toHaveBeenCalledTimes(3);
    const second = rest.get.mock.calls[1]?.[1] as { query: URLSearchParams };
    expect(second.query.get("before")).toBe(String(900_000_000_000_000_000n + 901n));
    expect(second.query.get("limit")).toBe("100");
    expect(result).toMatchObject({
      ok: true,
      paging: { maxPages: 3 },
      data: { messagesRead: 300, pages: 3, stoppedBecause: "page_limit" },
    });
    const data = result?.data as { transcript: string; nextBefore: string };
    const lines = data.transcript.split("\n");
    expect(lines).toHaveLength(300);
    expect(lines[0]).toContain("Ann: message 701");
    expect(lines.at(-1)).toContain("Ann: message 1000");
    expect(data.nextBefore).toBe(String(900_000_000_000_000_000n + 701n));
  });

  it("names speakers by server nickname, then display name, then username", async () => {
    const { client, rest } = makeClient({ "5": "Annie (mod)", "6": "Bob G" });
    rest.get.mockResolvedValueOnce([
      messageBy(3, { id: "7", username: "carol_x" }, "c"),
      messageBy(2, { id: "6", username: "bob", global_name: "Bob" }, "b"),
      messageBy(1, { id: "5", username: "ann", global_name: "Ann" }, "a"),
    ]);

    const [result] = await executeDiscordReads(client, ADMIN, TARGET_REPLY, [
      { id: "p", path, paging: { maxPages: 1 } },
    ]);

    const lines = ((result?.data ?? {}) as { transcript: string }).transcript.split("\n");
    expect(lines[0]).toContain(" Annie (mod): a");
    expect(lines[1]).toContain(" Bob G: b");
    expect(lines[2]).toContain(" carol_x: c");
  });

  it("tells accounts that share a label apart", async () => {
    const { client, rest } = makeClient({ "1005": "Sam", "1006": "Sam" });
    rest.get.mockResolvedValueOnce([
      messageBy(2, { id: "1006", username: "x" }, "b"),
      messageBy(1, { id: "1005", username: "y" }, "a"),
    ]);
    const [result] = await executeDiscordReads(client, ADMIN, TARGET_REPLY, [
      { id: "p", path, paging: { maxPages: 1 } },
    ]);
    const { transcript } = (result?.data ?? {}) as { transcript: string };
    expect(transcript).toContain(" Sam #1005: a");
    expect(transcript).toContain(" Sam #1006: b");
  });

  it("stops at the since boundary and at the channel start", async () => {
    const { client, rest } = makeClient();
    rest.get.mockResolvedValueOnce(messagePage(1000, 100));
    const cutoff = Date.parse(messagePage(1000, 1)[0]?.timestamp ?? "") - 35 * 60_000;
    const [since] = await executeDiscordReads(client, ADMIN, TARGET_REPLY, [
      { id: "p", path, paging: { maxPages: 5, sinceMs: cutoff } },
    ]);
    expect(rest.get).toHaveBeenCalledTimes(1);
    expect(since?.data).toMatchObject({ messagesRead: 4, stoppedBecause: "since_reached" });

    rest.get.mockReset();
    rest.get
      .mockResolvedValueOnce(messagePage(1000, 100))
      .mockResolvedValueOnce(messagePage(900, 7));
    const [start] = await executeDiscordReads(client, ADMIN, TARGET_REPLY, [
      { id: "p", path, paging: { maxPages: 5 } },
    ]);
    expect(start?.data).toMatchObject({ messagesRead: 107, stoppedBecause: "channel_start" });
  });

  it("stops at the transcript size budget and reports where to continue", async () => {
    const { client, rest } = makeClient();
    const fat = (from: number) =>
      messagePage(from, 100).map((m) => ({ ...m, content: "y".repeat(480) }));
    rest.get.mockResolvedValue(fat(1000));
    const [result] = await executeDiscordReads(client, ADMIN, TARGET_REPLY, [
      { id: "p", path, paging: { maxPages: 10 } },
    ]);
    const data = result?.data as {
      messagesRead: number;
      stoppedBecause: string;
      transcript: string;
    };
    expect(data.stoppedBecause).toBe("payload_budget");
    expect(data.transcript.length).toBeLessThanOrEqual(48_000);
    expect(data.messagesRead).toBeGreaterThan(50);
  });

  it("rejects paging on other paths and on non-before cursors", async () => {
    const { client } = makeClient();
    const results = await executeDiscordReads(client, ADMIN, TARGET_REPLY, [
      { id: "a", path: `/channels/${TARGET_CHANNEL}/pins`, paging: { maxPages: 2 } },
      { id: "b", path, query: { after: "1" }, paging: { maxPages: 2 } },
    ]);
    expect(results[0]).toMatchObject({ ok: false, error: "paging_only_for_channel_messages" });
    expect(results[1]).toMatchObject({ ok: false, error: "paging_requires_before" });
  });

  it("reports a failing page as an error result instead of throwing", async () => {
    const { client, rest } = makeClient();
    rest.get.mockRejectedValueOnce(new Error("boom"));
    const [result] = await executeDiscordReads(client, ADMIN, TARGET_REPLY, [
      { id: "p", path, paging: { maxPages: 2 } },
    ]);
    expect(result).toMatchObject({ ok: false, error: "Error: boom" });
  });
});

describe("executeAdminPlan", () => {
  it("executes operations verbatim with audit log reason and stops on first error", async () => {
    const { client, rest } = makeClient();
    rest.patch.mockRejectedValueOnce(new Error("Missing Permissions"));

    const plan = makePlan([
      {
        id: "op-1",
        actionType: "channel.create",
        description: "Create channel",
        method: "POST",
        path: `/guilds/${ADMIN.guildId}/channels`,
        body: { name: "ops", type: 0 },
        auditReason: "new ops channel",
        risk: "standard",
      },
      {
        id: "op-2",
        actionType: "channel.update",
        description: "Rename channel",
        method: "PATCH",
        path: `/channels/${TARGET_CHANNEL}`,
        body: { name: "renamed" },
        risk: "standard",
      },
      {
        id: "op-3",
        actionType: "role.assign",
        description: "Assign role",
        method: "PUT",
        path: `/guilds/${ADMIN.guildId}/members/444444444444444444/roles/555555555555555555`,
        risk: "standard",
      },
    ]);

    const res = await executeAdminPlan(client, ADMIN, plan);
    expect(res.outcome).toBe("failed");
    expect(res.results[0]).toMatchObject({ id: "op-1", status: "succeeded" });
    expect(res.results[1]).toMatchObject({ id: "op-2", status: "failed" });
    expect(res.results[2]).toEqual({ id: "op-3", status: "skipped" });

    expect(rest.post).toHaveBeenCalledWith(
      `/guilds/${ADMIN.guildId}/channels`,
      expect.objectContaining({
        body: { name: "ops", type: 0 },
        reason: buildAuditReason(plan, plan.operations[0]!),
      }),
    );
    expect(rest.put).not.toHaveBeenCalled();
  });

  it("enforces anti-lockout on bot managed role, active thread, parent channel, parent category, and foreign invites", async () => {
    const { client, rest } = makeClient();

    const managedRolePlan = makePlan([
      {
        id: "op-bot-role",
        actionType: "role.position",
        description: "Move bot role",
        method: "PATCH",
        path: `/guilds/${ADMIN.guildId}/roles`,
        body: [{ id: BOT_MANAGED_ROLE, position: 1 }],
        risk: "standard",
      },
    ]);
    expect((await executeAdminPlan(client, ADMIN, managedRolePlan)).results[0]).toMatchObject({
      error: "bot_managed_role_forbidden",
    });

    // Parent category of the admin channel is protected against deletion, @everyone exposure,
    // and owner/bot lockout denies, while allowing safe non-destructive role overwrite edits.
    const categoryLockoutPlan = makePlan([
      {
        id: "op-cat",
        actionType: "channel.delete",
        description: "Delete parent category",
        method: "DELETE",
        path: `/channels/${CATEGORY_ID}`,
        risk: "high",
      },
    ]);
    expect((await executeAdminPlan(client, ADMIN, categoryLockoutPlan)).results[0]).toMatchObject({
      error: "admin_channel_lockout_forbidden",
    });

    const exposeEveryonePlan = makePlan([
      {
        id: "op-expose",
        actionType: "channel.update",
        description: "Expose admin channel to @everyone",
        method: "PATCH",
        path: `/channels/${ADMIN_CHANNEL}`,
        body: {
          permission_overwrites: [{ id: ADMIN.guildId, type: 0, allow: "1024", deny: "0" }],
        },
        risk: "high",
      },
    ]);
    expect((await executeAdminPlan(client, ADMIN, exposeEveryonePlan)).results[0]).toMatchObject({
      error: "admin_channel_lockout_forbidden",
    });

    const denyBotRolePlan = makePlan([
      {
        id: "op-deny-bot",
        actionType: "channel.overwrite.set",
        description: "Deny bot role SendMessages on admin channel",
        method: "PUT",
        path: `/channels/${ADMIN_CHANNEL}/permissions/${BOT_MANAGED_ROLE}`,
        body: { type: 0, allow: "0", deny: "2048" },
        risk: "high",
      },
    ]);
    expect((await executeAdminPlan(client, ADMIN, denyBotRolePlan)).results[0]).toMatchObject({
      error: "admin_channel_lockout_forbidden",
    });

    const safeOverwritePlan = makePlan([
      {
        id: "op-safe-patch",
        actionType: "channel.update",
        description: "Refactor overwrites on admin channel",
        method: "PATCH",
        path: `/channels/${ADMIN_CHANNEL}`,
        body: {
          permission_overwrites: [
            { id: ADMIN.guildId, type: 0, allow: "0", deny: "1024" },
            { id: "555555555555555555", type: 0, allow: "1024", deny: "0" },
          ],
        },
        risk: "high",
      },
      {
        id: "op-safe-del-ow",
        actionType: "channel.overwrite.delete",
        description: "Delete redundant role overwrite on admin channel",
        method: "DELETE",
        path: `/channels/${ADMIN_CHANNEL}/permissions/555555555555555555`,
        risk: "high",
      },
    ]);
    const safeRes = await executeAdminPlan(client, ADMIN, safeOverwritePlan);
    expect(safeRes.outcome).toBe("completed");
    expect(safeRes.results.every((r) => r.status === "succeeded")).toBe(true);

    // Foreign invite cannot be deleted.
    const foreignInvitePlan = makePlan([
      {
        id: "op-inv",
        actionType: "invite.delete",
        description: "Delete foreign invite",
        method: "DELETE",
        path: "/invites/foreign-code",
        risk: "high",
      },
    ]);
    expect((await executeAdminPlan(client, ADMIN, foreignInvitePlan)).results[0]).toMatchObject({
      error: "invite_not_in_target_guild",
    });
    expect(rest.delete).toHaveBeenCalledTimes(1);
  });
});
