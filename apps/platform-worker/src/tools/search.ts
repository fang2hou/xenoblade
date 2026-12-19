import type { ToolSet } from "ai";
import { z } from "zod";

import { defineTool } from "./define";

// ── Brave API response shapes ─────────────────────────────────────────────

// Every field is optional: Brave may omit any of them, so any object parses.
const braveSearchResponse = z.object({
  web: z
    .object({
      results: z
        .array(
          z.object({
            title: z.string().optional(),
            url: z.string().optional(),
            description: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

const braveAnswerResponse = z.object({
  choices: z
    .array(z.object({ message: z.object({ content: z.string().optional() }).optional() }))
    .optional(),
});

const queryInput = (description: string) => z.object({ query: z.string().describe(description) });

type SearchOutput =
  | { results: Array<{ title: string; url: string; description: string }>; error?: string }
  | { results: never[]; error: string };

type AnswerOutput = { answer: string | null; error?: string };

/**
 * Web lookups (`web_search` and `web_answer` together) one generation may
 * make. Shared by both tools and read by the generation's per-step budget note.
 */
export interface WebSearchBudget {
  remaining: number;
}

/** Returned instead of a lookup once the turn's web budget is spent. */
const BUDGET_SPENT = "search_budget_spent: answer from what you already have";

/** Spend one lookup; false once the budget is gone. */
function spend(budget: WebSearchBudget | undefined): boolean {
  if (budget === undefined) return true;
  if (budget.remaining <= 0) {
    console.log(JSON.stringify({ event: "web_budget_spent" }));
    return false;
  }
  budget.remaining -= 1;
  return true;
}

// ── Tool factory ───────────────────────────────────────────────────────────

/**
 * Create the Brave Search tool set: `web_search` for raw result listings and
 * `web_answer` for a synthesized grounded answer.
 *
 * Both tools are always present. When an API key is absent or the request
 * fails, they return a structured error object so the model can degrade
 * gracefully — no tool failure is fatal.
 */
export function createSearchTools(env: Env, budget?: WebSearchBudget): ToolSet {
  return {
    /**
     * Search the web and return the top 5 results with title, URL, and a
     * short description.
     */
    web_search: defineTool({
      name: "web_search",
      description:
        "Search the web for current information, recent events, or facts you are unsure about. " +
        "Returns titles, URLs, and short descriptions for the top results.",
      input: queryInput("The search query (be concise and specific)."),
      fail: (code): SearchOutput => ({
        results: [],
        error: code === "invalid_input" ? "invalid_input" : "Search request failed",
      }),
      execute: async ({ query }): Promise<SearchOutput> => {
        if (!spend(budget)) return { results: [], error: BUDGET_SPENT };
        const url =
          "https://api.search.brave.com/res/v1/web/search" +
          `?q=${encodeURIComponent(query)}&count=5`;

        const response = await fetch(url, {
          headers: {
            Accept: "application/json",
            "X-Subscription-Token": env.BRAVE_SEARCH_API_KEY,
          },
          signal: AbortSignal.timeout(10_000),
        });

        if (!response.ok) {
          console.log(JSON.stringify({ event: "brave_search_error", status: response.status }));
          return { results: [], error: `Search returned HTTP ${response.status}` };
        }

        const parsed = braveSearchResponse.safeParse(await response.json());
        const results = ((parsed.success ? parsed.data.web?.results : undefined) ?? [])
          .slice(0, 5)
          .map((r) => ({
            title: r.title ?? "",
            url: r.url ?? "",
            description: r.description ?? "",
          }));

        return { results };
      },
    }),

    /**
     * Get a synthesized AI answer to a factual question, grounded in web
     * search results via Brave's chat completions endpoint.
     */
    web_answer: defineTool({
      name: "web_answer",
      description:
        "Get a synthesized AI answer to a factual question, grounded in web search results. " +
        "Use when you need a concise answer rather than a list of search results.",
      input: queryInput("The question to answer."),
      fail: (code): AnswerOutput => ({
        answer: null,
        error: code === "invalid_input" ? "invalid_input" : "Answer request failed",
      }),
      execute: async ({ query }): Promise<AnswerOutput> => {
        if (!spend(budget)) return { answer: null, error: BUDGET_SPENT };
        const response = await fetch("https://api.search.brave.com/res/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-Subscription-Token": env.BRAVE_ANSWER_API_KEY,
          },
          body: JSON.stringify({
            model: "auto",
            messages: [{ role: "user", content: query }],
          }),
          signal: AbortSignal.timeout(15_000),
        });

        if (!response.ok) {
          console.log(JSON.stringify({ event: "brave_answer_error", status: response.status }));
          return { answer: null, error: `Answer returned HTTP ${response.status}` };
        }

        const parsed = braveAnswerResponse.safeParse(await response.json());
        const answer = parsed.success ? parsed.data.choices?.[0]?.message?.content : undefined;
        if (answer && answer.trim()) {
          return { answer: answer.trim() };
        }
        return { answer: null, error: "Empty answer" };
      },
    }),
  };
}
