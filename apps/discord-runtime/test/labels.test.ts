import { describe, expect, it, vi } from "vitest";
import type { HistoryMessage } from "@xenoblade/contracts";

import { applyAuthorLabels, resolveAuthorLabels } from "../src/labels";

function said(id: string, authorId: string, authorName: string, isBot = false): HistoryMessage {
  return { id, text: id, authorId, authorName, isBot, createdAt: 1 };
}

function guild(options: {
  cached?: Record<string, string>;
  fetched?: Record<string, string>;
  fail?: boolean;
}) {
  const fetch = vi.fn<(options: { user: string[] }) => Promise<Map<string, unknown>>>(
    async ({ user }) => {
      if (options.fail === true) throw new Error("boom");
      return new Map(
        user.flatMap((id) => {
          const name = options.fetched?.[id];
          return name === undefined ? [] : [[id, { id, displayName: name }] as const];
        }),
      );
    },
  );
  const cache = new Map(
    Object.entries(options.cached ?? {}).map(([id, name]) => [id, { id, displayName: name }]),
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal guild stub
  return { fetch, guild: { members: { cache, fetch } } as never };
}

const trigger = { userId: "u1", label: "Nick" };

describe("resolveAuthorLabels", () => {
  it("prefers the cached member's name over the one the message carried", async () => {
    const { guild: g, fetch } = guild({ cached: { u2: "Server Bob" } });
    const labels = await resolveAuthorLabels(g, trigger, [said("m1", "u2", "bob_global")]);
    expect(labels.get("u2")).toBe("Server Bob");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("looks up uncached members in one batch", async () => {
    const { guild: g, fetch } = guild({ fetched: { u2: "Server Bob", u3: "Cy" } });
    const labels = await resolveAuthorLabels(g, trigger, [
      said("m1", "u2", "bob_global"),
      said("m2", "u3", "cy_global"),
      said("m3", "u2", "bob_global"),
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith({ user: ["u2", "u3"] });
    expect([labels.get("u2"), labels.get("u3")]).toEqual(["Server Bob", "Cy"]);
  });

  it("keeps the carried name when the lookup fails", async () => {
    const { guild: g } = guild({ fail: true });
    const labels = await resolveAuthorLabels(g, trigger, [said("m1", "u2", "bob_global")]);
    expect(labels.get("u2")).toBe("bob_global");
  });

  it("gives the triggering user the live label for every message of theirs", async () => {
    const { guild: g } = guild({ cached: { u1: "OldNick" } });
    const messages = [said("m1", "u1", "global_name")];
    const labels = await resolveAuthorLabels(g, trigger, messages);
    expect(applyAuthorLabels(messages, labels)[0]?.authorName).toBe("Nick");
  });

  it("suffixes accounts that would share a label, never the triggering user", async () => {
    const { guild: g } = guild({ cached: { u2: "Nick", u3: "Sam", u4: "Sam" } });
    const labels = await resolveAuthorLabels(g, trigger, [
      said("m1", "u2", "x"),
      said("m2", "u3", "x"),
      said("m3", "u4", "x"),
    ]);
    expect(labels.get("u1")).toBe("Nick");
    expect(labels.get("u2")).toBe("Nick #u2");
    expect(labels.get("u3")).toBe("Sam #u3");
    expect(labels.get("u4")).toBe("Sam #u4");
  });

  it("works without a guild and leaves bot messages alone", async () => {
    const messages = [said("m1", "u2", "Bob"), said("m2", "bot", "Xenoblade", true)];
    const labels = await resolveAuthorLabels(null, trigger, messages);
    expect(applyAuthorLabels(messages, labels).map((m) => m.authorName)).toEqual([
      "Bob",
      "Xenoblade",
    ]);
  });
});
