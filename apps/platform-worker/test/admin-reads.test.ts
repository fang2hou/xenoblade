import { describe, expect, it } from "vitest";
import type { AdminReadBudget, DiscordReadResult } from "@xenoblade/contracts";

import type { AdminConfig } from "../src/admin-plans";
import {
  ADMIN_GUIDANCE,
  formatAdminReadResultsBlock,
  MAX_ADMIN_READ_TOTAL_CHARS,
} from "../src/prompt";
import {
  adminReadsOpen,
  createAdminTools,
  extractDiscordReadRequests,
  MAX_DISCORD_READS_PER_HOP,
} from "../src/tools/admin-tools";

const GUILD_ID = "100000000000000001";
const CHANNEL_ID = "222222222222222222";
const CFG: AdminConfig = { guildId: GUILD_ID, ownerUserId: "200000000000000002" };

const budget = (overrides: Partial<AdminReadBudget> = {}): AdminReadBudget => ({
  hop: 0,
  maxHops: 20,
  readsUsed: 0,
  maxReadsPerHop: 10,
  ...overrides,
});

type Exec = { execute: (args: unknown) => Promise<Record<string, unknown>> };

function readTool(readBudget?: AdminReadBudget, readResults: DiscordReadResult[] = []): Exec {
  const tools = createAdminTools({
    config: CFG,
    protectedChannelIds: [],
    readResults,
    ...(readBudget === undefined ? {} : { readBudget }),
  });
  return tools.discord_api_read as unknown as Exec;
}

describe("admin read budget", () => {
  it("allows up to 20 hops of 10 reads, and the system prompt says so", () => {
    expect(MAX_DISCORD_READS_PER_HOP).toBe(10);
    expect(ADMIN_GUIDANCE).toContain("20 read hops");
    expect(ADMIN_GUIDANCE).toContain("10 reads per hop");
  });

  it("withholds discord_api_read once hops are used up or the Runtime closes reads", () => {
    expect(adminReadsOpen(undefined)).toBe(true);
    expect(adminReadsOpen(budget({ hop: 19 }))).toBe(true);
    expect(adminReadsOpen(budget({ hop: 20 }))).toBe(false);
    expect(adminReadsOpen(budget({ closedReason: "deadline" }))).toBe(false);
    const tools = createAdminTools({
      config: CFG,
      protectedChannelIds: [],
      readResults: [],
      readBudget: budget({ hop: 20 }),
    });
    expect(tools.discord_api_read).toBeUndefined();
    expect(tools.admin_plan_batch).toBeDefined();
  });

  it("queues at most 10 distinct reads per hop", () => {
    const results = Array.from({ length: 14 }, (_, i) => ({
      toolName: "discord_api_read",
      output: {
        status: "waiting_for_runtime_read",
        request: { id: `r${i}`, path: `/channels/${CHANNEL_ID}/pins`, query: { n: String(i) } },
      },
    }));
    expect(extractDiscordReadRequests(results)).toHaveLength(10);
  });

  it("tells the model the remaining hops, or that reads are closed", () => {
    const open = formatAdminReadResultsBlock([], budget({ hop: 3, readsUsed: 12 }));
    expect(open).toContain("hop 3 of 20 used (17 left)");
    expect(open).toContain("12 reads so far");
    const closed = formatAdminReadResultsBlock([], budget({ hop: 20, readsUsed: 90 }));
    expect(closed).toContain("closed");
    expect(closed).toContain("partial answer");
    const deadline = formatAdminReadResultsBlock([], budget({ closedReason: "deadline" }));
    expect(deadline).toContain("time allowance");
  });
});

describe("paged message reads", () => {
  it("queues a paged read only for a channel's messages", async () => {
    const tool = readTool();
    const ok = await tool.execute({
      path: `/channels/${CHANNEL_ID}/messages`,
      max_pages: 99,
      since: "2026-11-24T00:00:00Z",
    });
    expect(ok).toMatchObject({
      status: "waiting_for_runtime_read",
      request: {
        path: `/channels/${CHANNEL_ID}/messages`,
        paging: { maxPages: 10, sinceMs: Date.parse("2026-11-24T00:00:00Z") },
      },
    });
    expect(await tool.execute({ path: `/channels/${CHANNEL_ID}/pins`, max_pages: 3 })).toEqual({
      status: "error",
      code: "paging_only_for_channel_messages",
    });
    expect(
      await tool.execute({ path: `/channels/${CHANNEL_ID}/messages`, since: "yesterday-ish" }),
    ).toEqual({ status: "error", code: "invalid_paging" });
  });

  it("serves a repeated paged read from the earlier result, but not a different window", async () => {
    const paging = { maxPages: 3 };
    const earlier: DiscordReadResult = {
      id: "r1",
      path: `/channels/${CHANNEL_ID}/messages`,
      paging,
      ok: true,
      status: 200,
      data: { transcript: "x" },
    };
    const tool = readTool(budget({ hop: 1 }), [earlier]);
    expect(await tool.execute({ path: earlier.path, max_pages: 3 })).toMatchObject({
      status: "ok",
      cached: true,
    });
    expect(await tool.execute({ path: earlier.path, max_pages: 4 })).toMatchObject({
      status: "waiting_for_runtime_read",
    });
  });
});

describe("read-result block bound", () => {
  const big = (id: string, chars: number): DiscordReadResult => ({
    id,
    path: `/channels/${CHANNEL_ID}/messages`,
    ok: true,
    status: 200,
    data: { transcript: "x".repeat(chars) },
  });

  it("keeps results whole while they fit and flags the cut and omitted ones", () => {
    const block = formatAdminReadResultsBlock(
      [big("a", 60_000), big("b", 60_000), big("c", 60_000), big("d", 10_000)],
      budget(),
    );
    expect(block).toContain("…[truncated]");
    expect(block).toContain("[omitted: read-result budget");
    expect(block).toContain("was exceeded");
    expect(block.length).toBeLessThan(MAX_ADMIN_READ_TOTAL_CHARS + 2_000);
  });

  it("shows failed reads as errors the model can see", () => {
    const failed: DiscordReadResult = {
      id: "e",
      path: `/channels/${CHANNEL_ID}/messages`,
      ok: false,
      status: 403,
      error: "Missing Access",
    };
    expect(formatAdminReadResultsBlock([failed], budget({ hop: 1 }))).toContain(
      'ERROR 403):\n{"error":"Missing Access"}',
    );
  });
});
