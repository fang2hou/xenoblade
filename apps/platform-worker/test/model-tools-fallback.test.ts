import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateText } from "ai";
import type * as Ai from "ai";
import { createModel, setModelChainsForTest } from "@xenoblade/ai";
import type * as AiPackage from "@xenoblade/ai";

import { createReadUrlTool } from "../src/tools/read-url";
import { createVisionTool } from "../src/tools/vision";
import { TEST_SESSION_ID } from "./helpers/session";

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof Ai>();
  return { ...actual, generateText: vi.fn() };
});

vi.mock("@xenoblade/ai", async (importOriginal) => {
  const actual = await importOriginal<typeof AiPackage>();
  return {
    ...actual,
    createModel: vi.fn((_env, config) => ({ modelId: config.id }) as unknown as Ai.LanguageModel),
  };
});

const env = { COMMANDCODE_API_KEY: "test-key", SESSION_ID_KEY: "test-session-key" } as Env;

beforeEach(() => {
  setModelChainsForTest({
    summarization: [{ id: "test/sum-primary" }, { id: "test/sum-fallback" }],
    vision: [{ id: "test/vision-primary" }, { id: "test/vision-fallback" }],
  });
});

const options = { toolCallId: "t1", messages: [], context: {} };

function reply(text: string): Ai.GenerateTextResult<Ai.ToolSet, never, never> {
  return { text } as unknown as Ai.GenerateTextResult<Ai.ToolSet, never, never>;
}

function calledModels(): string[] {
  return vi
    .mocked(generateText)
    .mock.calls.map((call) => String((call[0].model as never as { modelId: string }).modelId));
}

afterEach(() => {
  setModelChainsForTest(undefined);
  vi.mocked(generateText).mockReset();
  vi.unstubAllGlobals();
});

describe("read_url compression", () => {
  const page = `<html><body><p>${"fact ".repeat(1000)}</p></body></html>`;

  function stubPage(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(page)),
    );
  }

  it("falls back to the next summarization model when the first fails", async () => {
    stubPage();
    vi.mocked(generateText)
      .mockRejectedValueOnce(new Error("primary down"))
      .mockResolvedValueOnce(reply("Key facts."));
    const result = await createReadUrlTool(env, TEST_SESSION_ID).execute?.(
      { url: "https://example.com/a" },
      options,
    );
    expect(result).toMatchObject({ content: "Key facts.", compressed: true });
    expect(calledModels()).toEqual(["test/sum-primary", "test/sum-fallback"]);
  });

  it("returns the truncated raw text when every summarization model fails", async () => {
    stubPage();
    vi.mocked(generateText).mockRejectedValue(new Error("all down"));
    const result = await createReadUrlTool(env, TEST_SESSION_ID).execute?.(
      { url: "https://example.com/a" },
      options,
    );
    expect(result).toMatchObject({ compressed: false });
    expect(calledModels()).toHaveLength(2);
  });
});

describe("vision_describe", () => {
  const input = { url: "https://cdn.example.com/a.png" };

  it("falls back to the next vision model when the first fails", async () => {
    vi.mocked(generateText)
      .mockRejectedValueOnce(new Error("primary down"))
      .mockResolvedValueOnce(reply("A cat."));
    const result = await createVisionTool(env, TEST_SESSION_ID).vision_describe?.execute?.(
      input,
      options,
    );
    expect(result).toEqual({ description: "A cat." });
    expect(calledModels()).toEqual(["test/vision-primary", "test/vision-fallback"]);
    expect(vi.mocked(createModel).mock.calls.every((call) => call[2] === TEST_SESSION_ID)).toBe(
      true,
    );
  });

  it("reports an error object when every vision model fails", async () => {
    vi.mocked(generateText).mockRejectedValue(new Error("all down"));
    const result = await createVisionTool(env, TEST_SESSION_ID).vision_describe?.execute?.(
      input,
      options,
    );
    expect(result).toMatchObject({ description: null });
    expect(calledModels()).toHaveLength(2);
  });
});
