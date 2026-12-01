/**
 * Vision tool — lets text-only models (e.g. DeepSeek) "see" images by
 * delegating to a vision model (Xiaomi MiMo V2.5) on OpenRouter.
 *
 * Primary model (Luna) sees images natively; this tool is still available
 * to it as an optional analytical aid. Fallback models (DeepSeek) rely on
 * this tool entirely for image understanding.
 */
import { generateText } from "ai";
import type { ToolSet } from "ai";
import { createModel, getModelChain, resolveMaxOutputTokens, runChain } from "@xenoblade/ai";
import { z } from "zod";

import { defineTool } from "./define";

type VisionOutput =
  | { description: string; error?: undefined }
  | { description: null; error: string };

/** Output token budget for `vision_describe` (includes thinking tokens on reasoning vision models). */
const VISION_MAX_OUTPUT_TOKENS = 20_480;

/** Total budget for one image across the vision chain. */
const VISION_DEADLINE_MS = 30_000;

export function createVisionTool(env: Env): ToolSet {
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
            attempt: ({ config, remainingMs }) =>
              generateText({
                model: createModel(env, config),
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
