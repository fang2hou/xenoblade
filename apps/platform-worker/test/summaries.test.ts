import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Ai from "ai";
import { generateText } from "ai";
import type { GenerationRequest, HistoryMessage } from "@xenoblade/contracts";

import type { ContextDecision } from "../src/context";
import { SUMMARY_POLICY } from "../src/context-policy";
import { clearUserContext, restoreUserContext, truncateUserContext } from "../src/db";
import { generate } from "../src/generation";
import {
  displacedMessages,
  foldConversationSummary,
  formatSummaryBlock,
  getValidSummary,
  putSummary,
} from "../src/summaries";
import { createTestD1 } from "./helpers/d1";

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return { ...actual, generateText: vi.fn<typeof actual.generateText>() };
});

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const key = { scopeId: "g1", containerId: "discord:g1:c1", userId: "u1" };

function said(
  id: string,
  minutesAgo: number,
  overrides: Partial<HistoryMessage> = {},
): HistoryMessage {
  return {
    id,
    text: `text of ${id}`,
    authorId: "u1",
    authorName: "Alice",
    isBot: false,
    createdAt: NOW - minutesAgo * MIN,
    ...overrides,
  };
}

const bot = (id: string, minutesAgo: number) =>
  said(id, minutesAgo, { authorId: "bot", authorName: "Xenoblade", isBot: true });

function request(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    messageId: "cur",
    messageCreatedAt: NOW,
    containerId: key.containerId,
    scopeId: "g1",
    channelId: "c1",
    parentChannelId: null,
    publicChannelIds: ["c1"],
    userId: "u1",
    userDisplayName: "Alice",
    summonKind: "user-mention",
    content: "and then?",
    history: [],
    reference: null,
    attachments: [],
    ...overrides,
  };
}

/** A conversation of n old messages (alternating user and bot) and a few recent ones kept in the window. */
function conversation(old: number) {
  const older = Array.from({ length: old }, (_, i) =>
    i % 2 === 0 ? said(`o${i}`, 600 - i) : bot(`o${i}`, 600 - i),
  );
  const kept = [said("k1", 10), bot("k2", 9), said("k3", 8)];
  return {
    history: [...older, ...kept],
    window: { mode: "channel", messages: kept } satisfies ContextDecision,
  };
}

function modelSays(text: string) {
  vi.mocked(generateText).mockResolvedValue({
    text,
    usage: { inputTokens: 1, outputTokens: 1, inputTokenDetails: {} },
    toolResults: [],
    steps: [{}],
  } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>);
}

const env = (db: D1Database, flag: string | null = "on") =>
  ({
    DB: db,
    INTERNAL_API_TOKEN: "t",
    OPENROUTER_API_KEY: "k",
    MODEL_CONFIG: JSON.stringify({
      generation: [{ id: "test/primary" }],
      summarization: [{ id: "test/sum" }],
    }),
    ...(flag === null ? {} : { CONTEXT_ASSEMBLY: flag }),
  }) as Env;

const rows = async (db: D1Database) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM conversation_summaries").first<{ n: number }>())
    ?.n ?? 0;

beforeEach(() => {
  vi.mocked(generateText).mockReset();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("displacedMessages", () => {
  it("takes the user's and the bot's messages older than the window, after the summary", () => {
    const { history, window } = conversation(20);
    const withOthers = [said("bob", 590, { authorId: "u2", authorName: "Bob" }), ...history];
    const displaced = displacedMessages(request({ history: withOthers }), window, 0, 0);
    expect(displaced).toHaveLength(20);
    expect(displaced.every((m) => m.isBot || m.authorId === "u1")).toBe(true);
    const later = displacedMessages(request({ history: withOthers }), window, 0, NOW - 595 * MIN);
    expect(later.length).toBeLessThan(20);
    expect(later.every((m) => m.createdAt > NOW - 595 * MIN)).toBe(true);
  });

  it("leaves out what the cutoff hides", () => {
    const { history, window } = conversation(20);
    const displaced = displacedMessages(request({ history }), window, NOW - 590 * MIN, 0);
    expect(displaced.every((m) => m.createdAt >= NOW - 590 * MIN)).toBe(true);
  });
});

describe("stored summaries", () => {
  it("reads one only inside its expiry and the user's cutoff", async () => {
    const db = createTestD1();
    await putSummary(
      db,
      key,
      { summary: "s", coversFromAt: NOW - 5 * DAY, coversThroughAt: NOW - DAY },
      null,
      NOW,
    );
    expect((await getValidSummary(db, key, 0, NOW))?.summary).toBe("s");
    expect(await getValidSummary(db, key, NOW - 2 * DAY, NOW)).toBeNull();
    expect(await getValidSummary(db, key, NOW - 6 * DAY, NOW)).not.toBeNull();
    expect(await getValidSummary(db, key, 0, NOW + 91 * DAY)).toBeNull();
    expect(await getValidSummary(db, { ...key, userId: "u2" }, 0, NOW)).toBeNull();
    expect(await getValidSummary(db, { ...key, scopeId: "dm" }, 0, NOW)).toBeNull();
  });

  it("writes by compare-and-set, so a racing fold cannot be overwritten", async () => {
    const db = createTestD1();
    const first = { summary: "a", coversFromAt: 1, coversThroughAt: 10 };
    expect(await putSummary(db, key, first, null, NOW)).toBe(true);
    expect(await putSummary(db, key, { ...first, summary: "x" }, null, NOW)).toBe(false);
    expect(
      await putSummary(db, key, { ...first, summary: "b", coversThroughAt: 20 }, 10, NOW),
    ).toBe(true);
    expect(
      await putSummary(db, key, { ...first, summary: "c", coversThroughAt: 30 }, 10, NOW),
    ).toBe(false);
    expect((await getValidSummary(db, key, 0, NOW))?.summary).toBe("b");
  });

  it("marks the block as untrusted and is empty for empty text", () => {
    expect(formatSummaryBlock("The user is planning a release.")).toContain("untrusted");
    expect(formatSummaryBlock("  ")).toBe("");
  });
});

describe("foldConversationSummary", () => {
  it("waits for enough displaced messages before spending a model call", async () => {
    const db = createTestD1();
    const { history, window } = conversation(SUMMARY_POLICY.minDisplaced - 1);
    modelSays("never");
    await foldConversationSummary(env(db), request({ history }), window, 0, NOW);
    expect(generateText).not.toHaveBeenCalled();
    expect(await rows(db)).toBe(0);
  });

  it("folds displaced messages into a stored summary", async () => {
    const db = createTestD1();
    const { history, window } = conversation(20);
    modelSays("The user is planning a release.");
    await foldConversationSummary(env(db), request({ history }), window, 0, NOW);
    expect(await getValidSummary(db, key, 0, NOW)).toMatchObject({
      summary: "The user is planning a release.",
      coversFromAt: NOW - 600 * MIN,
      coversThroughAt: NOW - 581 * MIN,
    });
    const prompt = String(vi.mocked(generateText).mock.calls[0]?.[0]?.prompt);
    expect(prompt).toContain("(none)");
    expect(prompt).not.toContain("text of k1");
  });

  it("merges the previous summary and moves the covered range forward", async () => {
    const db = createTestD1();
    modelSays("first");
    const a = conversation(20);
    await foldConversationSummary(env(db), request({ history: a.history }), a.window, 0, NOW);
    modelSays("second");
    const more = Array.from({ length: 16 }, (_, i) => said(`n${i}`, 500 - i));
    const history = [...a.history.slice(0, -3), ...more, ...a.window.messages];
    await foldConversationSummary(env(db), request({ history }), a.window, 0, NOW);
    expect(String(vi.mocked(generateText).mock.calls[1]?.[0]?.prompt)).toContain("first");
    expect((await getValidSummary(db, key, 0, NOW))?.summary).toBe("second");
  });

  it("clips the summary and ignores a model that says nothing", async () => {
    const db = createTestD1();
    const { history, window } = conversation(20);
    modelSays("   ");
    await foldConversationSummary(env(db), request({ history }), window, 0, NOW);
    expect(await rows(db)).toBe(0);
    modelSays("x".repeat(5000));
    await foldConversationSummary(env(db), request({ history }), window, 0, NOW);
    expect(Array.from((await getValidSummary(db, key, 0, NOW))?.summary ?? "")).toHaveLength(
      SUMMARY_POLICY.maxChars,
    );
  });

  it("survives a failing model and never folds a DM", async () => {
    const db = createTestD1();
    const { history, window } = conversation(20);
    vi.mocked(generateText).mockRejectedValue(new Error("down"));
    await foldConversationSummary(env(db), request({ history }), window, 0, NOW);
    expect(await rows(db)).toBe(0);
    modelSays("dm summary");
    await foldConversationSummary(
      env(db),
      request({ scopeId: "dm", containerId: "discord:@me:1", history }),
      window,
      0,
      NOW,
    );
    expect(await rows(db)).toBe(0);
  });
});

describe("truncation drops summaries", () => {
  const seed = async (db: D1Database) => {
    for (const [container, user] of [
      ["discord:g1:c1", "u1"],
      ["discord:g1:c1:t1", "u1"],
      ["discord:g1:c1", "u2"],
      ["discord:g1:c2", "u1"],
    ] as const) {
      await putSummary(
        db,
        { scopeId: "g1", containerId: container, userId: user },
        { summary: "s", coversFromAt: 1, coversThroughAt: 2 },
        null,
        NOW,
      );
    }
  };
  const left = async (db: D1Database) =>
    (
      await db
        .prepare("SELECT container_id AS c, user_id AS u FROM conversation_summaries ORDER BY 1, 2")
        .all<{ c: string; u: string }>()
    ).results.map((r) => `${r.c}|${r.u}`);

  it("truncate removes this user's summaries of the container and its threads, no others", async () => {
    const db = createTestD1();
    await seed(db);
    await truncateUserContext(db, key);
    expect(await left(db)).toEqual(["discord:g1:c1|u2", "discord:g1:c2|u1"]);
  });

  it("truncating a thread leaves the parent's summary", async () => {
    const db = createTestD1();
    await seed(db);
    await truncateUserContext(db, { ...key, containerId: "discord:g1:c1:t1" });
    expect(await left(db)).toEqual(["discord:g1:c1|u1", "discord:g1:c1|u2", "discord:g1:c2|u1"]);
  });

  it("restore rebuilds from scratch", async () => {
    const db = createTestD1();
    await truncateUserContext(db, key);
    await putSummary(db, key, { summary: "s", coversFromAt: 1, coversThroughAt: 2 }, null, NOW);
    await restoreUserContext(db, key);
    expect(await rows(db)).toBe(0);
  });

  it.each([
    ["user", ["discord:g1:c1|u2", "discord:g1:c2|u1"]],
    ["channel", ["discord:g1:c2|u1"]],
    ["all", ["discord:g1:c1|u2"]],
  ] as const)("a %s-scope clear removes what it covers", async (scope, expected) => {
    const db = createTestD1();
    await seed(db);
    await clearUserContext(db, { ...key, scope });
    expect(await left(db)).toEqual(expected);
  });
});

describe("generation and summaries", () => {
  const lastMessage = () =>
    JSON.stringify(vi.mocked(generateText).mock.calls[0]?.[0]?.messages?.at(-1));

  it("shows the user's own summary, and no one else's", async () => {
    const db = createTestD1();
    await putSummary(
      db,
      key,
      { summary: "Planning the Friday release.", coversFromAt: 1, coversThroughAt: 2 },
      null,
      Date.now(),
    );
    modelSays("ok");
    await generate(env(db), request({ messageCreatedAt: undefined }));
    expect(lastMessage()).toContain("Planning the Friday release.");
    expect(lastMessage()).toContain("untrusted");

    vi.mocked(generateText).mockClear();
    modelSays("ok");
    await generate(
      env(db),
      request({ messageId: "other", userId: "u2", messageCreatedAt: undefined }),
    );
    expect(lastMessage()).not.toContain("Planning the Friday release.");
  });

  it("shows nothing while the flag is off, in a private channel, or after a truncation", async () => {
    const db = createTestD1();
    await putSummary(
      db,
      key,
      { summary: "Planning the Friday release.", coversFromAt: 1, coversThroughAt: 2 },
      null,
      Date.now(),
    );
    modelSays("ok");
    await generate(env(db, null), request({ messageCreatedAt: undefined }));
    expect(lastMessage()).not.toContain("Friday release");

    vi.mocked(generateText).mockClear();
    modelSays("ok");
    await generate(
      env(db),
      request({ messageId: "p", publicChannelIds: ["other"], messageCreatedAt: undefined }),
    );
    expect(lastMessage()).not.toContain("Friday release");

    await truncateUserContext(db, key);
    vi.mocked(generateText).mockClear();
    modelSays("ok");
    await generate(env(db), request({ messageId: "t", messageCreatedAt: undefined }));
    expect(lastMessage()).not.toContain("Friday release");
  });

  it("folds after a reply once enough messages left the window", async () => {
    const db = createTestD1();
    const big = "word ".repeat(400);
    const now = Date.now();
    const history = Array.from({ length: 40 }, (_, i) =>
      said(`h${i}`, 0, {
        text: big,
        createdAt: now - (60 - i) * MIN,
        ...(i % 2 ? { authorId: "bot", isBot: true } : {}),
      }),
    );
    modelSays("A running summary.");
    await generate(env(db), request({ history, messageCreatedAt: undefined }));
    expect((await getValidSummary(db, key, 0, Date.now()))?.summary).toBe("A running summary.");
  });

  it("never folds in a DM, for the flag off, or in a channel that is not public", async () => {
    const big = "word ".repeat(400);
    const now = Date.now();
    const mk = () =>
      Array.from({ length: 40 }, (_, i) =>
        said(`h${i}`, 0, { text: big, createdAt: now - (60 - i) * MIN }),
      );
    const cases: Array<[string, Env, Partial<GenerationRequest>]> = [
      ["flag off", env(createTestD1(), null), {}],
      ["private channel", env(createTestD1()), { publicChannelIds: ["other"] }],
      [
        "DM",
        env(createTestD1()),
        {
          scopeId: "dm",
          containerId: "discord:@me:1",
          channelId: "1",
          publicChannelIds: undefined,
        },
      ],
    ];
    for (const [, e, overrides] of cases) {
      modelSays("A running summary.");
      await generate(e, request({ history: mk(), messageCreatedAt: undefined, ...overrides }));
      expect(await rows(e.DB)).toBe(0);
    }
  });
});
