import { describe, expect, it, vi } from "vitest";

import {
  OPENROUTER_TRANSCRIPTION_URL,
  TranscriptionError,
  getModelChain,
  transcribeAudio,
} from "../src/index";

const env = { OPENROUTER_TRANSCRIPTION_KEY: "test-key" };

function reply(body: unknown, status = 200): typeof fetch {
  return vi.fn<typeof fetch>(async () => Response.json(body, { status }));
}

describe("transcribeAudio", () => {
  it("posts the file and model as multipart and reads text and usage", async () => {
    const fetchImpl = reply({
      text: " hello there ",
      usage: { seconds: 8.2, total_tokens: 99, cost: 0.0006 },
    });

    const result = await transcribeAudio(
      env,
      { id: "microsoft/mai-transcribe-2.5" },
      { audio: new Uint8Array([1, 2, 3]), format: "ogg", timeoutMs: 5_000, fetchImpl },
    );

    expect(result).toEqual({ text: "hello there", seconds: 8.2, tokens: 99, costUsd: 0.0006 });
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0] ?? [];
    expect(url).toBe(OPENROUTER_TRANSCRIPTION_URL);
    expect(init?.headers).toEqual({ Authorization: "Bearer test-key" });
    const form = init?.body;
    expect(form).toBeInstanceOf(FormData);
    expect((form as FormData).get("model")).toBe("microsoft/mai-transcribe-2.5");
    expect(((form as FormData).get("file") as File).name).toBe("audio.ogg");
  });

  it("fails with the status alone, never the provider's text", async () => {
    const fetchImpl = reply({ error: { message: "echoes your audio" } }, 502);
    const error = await transcribeAudio(
      env,
      { id: "m" },
      { audio: new Uint8Array(1), format: "mp3", timeoutMs: 1_000, fetchImpl },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TranscriptionError);
    expect(String(error)).not.toContain("echoes");
    expect((error as TranscriptionError).status).toBe(502);
  });

  it("rejects a response without text, and a missing key", async () => {
    await expect(
      transcribeAudio(
        env,
        { id: "m" },
        { audio: new Uint8Array(1), format: "ogg", timeoutMs: 1_000, fetchImpl: reply({}) },
      ),
    ).rejects.toBeInstanceOf(TranscriptionError);
    await expect(
      transcribeAudio(
        {},
        { id: "m" },
        { audio: new Uint8Array(1), format: "ogg", timeoutMs: 1_000 },
      ),
    ).rejects.toThrow("OPENROUTER_TRANSCRIPTION_KEY");
  });
});

describe("transcription chain", () => {
  it("defaults to MAI-Transcribe 2.5 alone, the one model its key may call", () => {
    expect(getModelChain(env, "transcription").map((m) => m.id)).toEqual([
      "microsoft/mai-transcribe-2.5",
    ]);
  });

  it("is replaced by TRANSCRIPTION_MODELS", () => {
    expect(
      getModelChain({ ...env, TRANSCRIPTION_MODELS: " a/one , b/two ,," }, "transcription").map(
        (m) => m.id,
      ),
    ).toEqual(["a/one", "b/two"]);
  });
});
