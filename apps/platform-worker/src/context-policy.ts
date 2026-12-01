/**
 * Context assembly policy (ADR-017). Every number that shapes what a
 * generation reads lives here, so the policy can be tuned in one place.
 */
export const CONTEXT_POLICY = {
  /** Estimated tokens of conversation a generation may read, all tiers together. */
  totalTokens: 12_000,
  /** Share of the budget for the live window of the conversation's own recent messages. */
  liveShare: 0.6,
  /** Most the thread's parent-channel context may take; it shrinks as the thread fills. */
  parentShare: 0.15,
  /** Share of the live window that other participants' messages may take. */
  otherParticipantsShare: 0.4,
  /** Share of the budget pinned messages (starter, reply chain) may take. */
  pinnedShare: 0.25,
  /** A silence this long ends the live conversation. */
  liveGapMs: 6 * 60 * 60 * 1000,
  /** The newest messages the live window keeps even across a long silence, so a returning conversation is never blind. */
  minLiveMessages: 6,
  /** Reply hops followed up from the triggering message. */
  replyChainHops: 8,
  /** Fixed per-message cost of a speaker label and turn framing. */
  messageOverheadTokens: 8,
} as const;

/** Automatic recall of older messages (ADR-017): when it runs and how much it may add. */
export const RECALL_POLICY = {
  /** Most messages one turn recalls. */
  maxMessages: 5,
  /** Most estimated tokens of recalled text, with a small framing cost per message. */
  maxTokens: 1_200,
  /** Longest excerpt of one recalled message, in characters. */
  messageChars: 400,
  /** Words of the request used as the query. */
  queryWords: 8,
  /** Matches read before ranking. */
  candidateLimit: 30,
  /** Half-life of the recency term of the ranking, in days. */
  recencyHalfLifeDays: 14,
  /** A live window with fewer messages from the user than this counts as a cold return. */
  coldReturnMessages: 4,
} as const;

/** Rolling per-user conversation summaries (ADR-017). */
export const SUMMARY_POLICY = {
  /** Displaced messages that must pile up before a fold is worth a model call. */
  minDisplaced: 15,
  /** Most displaced messages one fold reads; the newest, when more piled up. */
  maxFoldMessages: 60,
  /** Longest excerpt of one message given to the summarizer, in characters. */
  messageChars: 600,
  /** Longest stored summary, in characters (about 400 tokens). */
  maxChars: 1_200,
  /** Output tokens the summarizer may use, thinking included. */
  maxOutputTokens: 4_096,
  /** Wall-clock budget for the whole summarization chain. */
  deadlineMs: 25_000,
} as const;

/**
 * Whether the context assembly of ADR-017 is on for a guild. `CONTEXT_ASSEMBLY`
 * is `1`, `true`, `on`, or `all` for every guild, or a comma-separated list of
 * guild ids; unset or anything else keeps the earlier window.
 */
export function contextAssemblyEnabled(value: string | undefined, guildId: string): boolean {
  const raw = value?.trim().toLowerCase() ?? "";
  if (raw === "") return false;
  if (["1", "true", "on", "all"].includes(raw)) return true;
  return raw
    .split(",")
    .map((id) => id.trim())
    .includes(guildId.toLowerCase());
}
