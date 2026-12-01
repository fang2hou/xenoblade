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
