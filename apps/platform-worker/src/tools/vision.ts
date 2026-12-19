/**
 * Vision tool — describes an image from a URL through the vision chain
 * (DeepSeek V4.1 Flash, then the dedicated V4 Flash vision model) on the
 * Command Code Provider API.
 *
 * The generation chain's primary sees inline images natively; its text-only
 * fallback, and any model handed only a link, look at images through here.
 */
import { generateText } from "ai";
import type { ToolSet } from "ai";
import {
  createModel,
  describeFailure,
  getModelChain,
  resolveMaxOutputTokens,
  runChain,
  type SessionId,
} from "@xenoblade/ai";
import { z } from "zod";

import { defineTool } from "./define";

type VisionOutput =
  | { description: string; error?: undefined }
  | { description: null; error: string };

/** Output token budget for `vision_describe` (includes thinking tokens on reasoning vision models). */
const VISION_MAX_OUTPUT_TOKENS = 20_480;

/** Total budget for one image across the vision chain. */
const VISION_DEADLINE_MS = 30_000;

export function createVisionTool(env: Env, sessionId: SessionId): ToolSet {
  return {
    vision_describe: defineTool({
      name: "vision_describe",
      description:
        "Describe or analyze an image from a URL. " +
        "Use this when a message contains an image you cannot see directly, " +
        "or when you need detailed visual analysis. " +
        "Returns a text description of the image content.",
      input: z.object({
        url: z.string().describe("The image URL to analyze"),
        question: z
          .string()
          .optional()
          .describe("Specific question about the image (default: describe everything you see)"),
      }),
      fail: (code): VisionOutput => ({
        description: null,
        error: code === "invalid_input" ? "invalid_input" : "vision_failed",
      }),
      execute: async ({ url, question }): Promise<VisionOutput> => {
        const started = Date.now();
        try {
          const { value: result } = await runChain({
            chain: getModelChain(env, "vision"),
            deadlineAt: started + VISION_DEADLINE_MS,
            minAttemptMs: 1_000,
            deadlineError: () => new Error("vision deadline"),
            // Metadata only: the URL and the question are request content.
            onFailure: ({ attempt, error, durationMs }) => {
              console.log(
                JSON.stringify({
                  event: "vision_attempt_failed",
                  model: attempt.config.id,
                  ...describeFailure(error),
                  durationMs,
                }),
              );
            },
            attempt: ({ config, remainingMs }) =>
              generateText({
                model: createModel(env, config, sessionId),
                messages: [
                  {
                    role: "user",
                    content: [
                      {
                        type: "text",
                        text:
                          question ??
                          "Describe this image in detail. Note any text, objects, people, scenes, charts, or code visible.",
                      },
                      { type: "image", image: url },
                    ],
                  },
                ],
                maxOutputTokens: resolveMaxOutputTokens(config, VISION_MAX_OUTPUT_TOKENS),
                maxRetries: 1,
                timeout: remainingMs,
              }),
          });
          return { description: result.text };
        } catch (error) {
          // The error text can quote the image URL or provider output: name only.
          return {
            description: null,
            error: error instanceof Error ? error.name : "vision_failed",
          };
        }
      },
    }),
  };
}
