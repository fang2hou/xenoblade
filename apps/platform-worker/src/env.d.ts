/// <reference types="@cloudflare/workers-types" />

interface Env {
  DB: D1Database;
  BROWSER: Fetcher;
  /** Command Code Provider API key: every chat and vision model call. */
  COMMANDCODE_API_KEY?: string;
  /** HMAC key deriving each conversation's `CommandCode-Session-Id` from its container key. */
  SESSION_ID_KEY?: string;
  /** OpenRouter key restricted to the speech-to-text model (ADR-019); no other call uses OpenRouter. */
  OPENROUTER_TRANSCRIPTION_KEY?: string;
  /** Optional comma-separated OpenRouter speech-to-text model ids replacing the default transcription chain. */
  TRANSCRIPTION_MODELS?: string;
  INTERNAL_API_TOKEN: string;
  BRAVE_SEARCH_API_KEY: string;
  BRAVE_ANSWER_API_KEY: string;
  GITHUB_MCP_TOKEN: string;
  ARTIFICIAL_ANALYSIS_API_KEY: string;
  /** Optional owner-approved server administration gate (both required to enable). */
  ADMIN_GUILD_ID?: string;
  ADMIN_OWNER_USER_ID?: string;
}
