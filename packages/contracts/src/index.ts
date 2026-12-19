/**
 * Wire types for communication between Discord Runtime (gateway host) and
 * Platform Worker (Cloudflare). All types are JSON-serializable.
 *
 * This package is the single source of truth for the request/response contract.
 * Both apps import from here; CI contract tests verify compatibility.
 */

export * from "./source-policy";

// ── Discord Message Envelope ──────────────────────────────────────────────

export interface DiscordAttachment {
  id: string;
  url: string;
  contentType: string | null;
  size: number;
  /** File name as uploaded. */
  name?: string;
  /** Audio duration in seconds, as Discord reports it for voice messages. */
  durationSecs?: number;
  /** True for a Discord voice message (`IS_VOICE_MESSAGE`). */
  voice?: boolean;
  /**
   * The file's bytes, base64-encoded, as the Runtime downloaded them while
   * the attachment URL was fresh. Set only on image attachments of the
   * current turn, within the Runtime's size caps; the Worker hands these
   * bytes to the model instead of a URL anyone has to fetch again.
   */
  data?: string;
}

export interface DiscordMessageEnvelope {
  messageId: string;
  guildId: string | null;
  channelId: string;
  parentChannelId: string | null;
  threadId: string | null;
  /** Stable conversation key: `discord:<guildId|@me>:<channelId>[:<threadId>]` */
  containerId: string;
  /** `"dm"` or guild ID. */
  scopeId: string;
  author: { id: string; displayName: string; isBot: boolean };
  content: string;
  mentions: string[];
  mentionedRoleIds: string[];
  reference: null | {
    messageId: string;
    channelId: string;
    authorId: string | null;
  };
  attachments: DiscordAttachment[];
  createdAt: string;
}

// ── Summon Kind ───────────────────────────────────────────────────────────

export type SummonKind =
  | "user-mention"
  | "role-mention"
  | "reply-to-bot"
  | "slash-command"
  | "component"
  /** Non-command DM text from a chat-opted-in user (ADR-011). */
  | "dm-chat"
  /** A message that summons nobody, sent in a thread the bot follows (ADR-003 amendment). */
  | "thread-chat";

// ── History (context) ─────────────────────────────────────────────────────

export interface HistoryMessage {
  id: string;
  text: string;
  authorId: string;
  authorName: string;
  isBot: boolean;
  createdAt: number;
  /** The message this one replied to, when it was a Discord reply (ADR-017). */
  replyToId?: string;
  /**
   * True for a message through which the triggering user only asked for the
   * bot's previous reply to be redone (`retry_last_reply`). The question
   * being answered lies further back, so nothing reads such a message as a
   * prompt of its own.
   */
  retryRequest?: boolean;
  /**
   * Audio attachments (voice messages included) of the message. The Worker
   * transcribes them into the message's text (ADR-019); the Runtime adds no
   * marker of its own for them.
   */
  audioAttachments?: DiscordAttachment[];
}

// ── Generation ────────────────────────────────────────────────────────────

export interface GenerationRequest {
  /**
   * Discord message id: the Worker's dedup key. A continuation of a question
   * card carries an id derived from the question's.
   */
  messageId: string;
  /**
   * When the triggering message was sent, in epoch ms — for a continuation,
   * when the user answered. The stored turn of a guild conversation keeps it
   * as the prompt's own time, which later retries never move.
   */
  messageCreatedAt?: number;
  containerId: string;
  scopeId: string;
  channelId: string;
  /**
   * Parent channel id when `channelId` is a thread, else null.
   */
  parentChannelId?: string | null;
  /**
   * Channels of the guild that are public right now, as the Runtime's channel
   * cache sees them: every member can read them, and a private thread never
   * counts. When set, the history tools read stored messages of these
   * channels only, so a channel made private after its messages were indexed
   * is no longer readable. Omitted in a DM.
   */
  publicChannelIds?: string[];
  /**
   * Channels whose content this turn may read as context, by the owner's
   * source policy ({@link sourcePolicyFor}) for the channel it answers in:
   * the channels and the cached threads the policy admits, as the Runtime's
   * channel cache resolves them. A thread of a listed channel counts as
   * listed. The Worker reads stored messages of these channels only, unless
   * the policy admits the whole guild. Omitted in a DM.
   */
  sourceChannelIds?: string[];
  /**
   * The Runtime's current label (ADR-017: server nickname, display name,
   * username) for each account of the conversation, by author id. The history
   * tools report these in place of the name stored with an older message.
   */
  authorLabels?: Record<string, string>;
  userId: string;
  userDisplayName: string;
  summonKind: SummonKind;
  content: string;
  history: HistoryMessage[];
  reference: DiscordMessageEnvelope["reference"];
  attachments: DiscordAttachment[];
  /** When true, hints the pipeline that the user is asking about recent events. */
  searchHint?: boolean;
  /**
   * When set, this request regenerates the reply for the given original
   * message id. The Worker takes a short-lived lease on the regenerate slot
   * instead of the message-id dedup claim, so racing duplicate deliveries
   * are rejected while sequential re-runs stay allowed; the rolling
   * generation budget (reserve/finalize) remains the real bound on totals.
   *
   * Dormant since ADR-015 was superseded (2026-11-25): the Runtime sends it
   * no more — asking again in natural language (`retry_last_reply`) posts a
   * new reply instead — and the field stays optional so the two tiers can be
   * deployed in either order.
   */
  regenerateOf?: string;
  /**
   * Messages of a thread's parent channel that led up to the triggering one,
   * oldest first. The Worker reads them as the discussion the thread was
   * started from, ahead of `history` (ADR-003 amendment). Only the first turn
   * of a started thread sends any.
   */
  anchorHistory?: HistoryMessage[];
  /**
   * Set to true by the Runtime ONLY when the turn runs inside a verified
   * non-public channel (or a thread under one) of the configured admin guild,
   * triggered by the configured owner. The Worker independently re-checks the
   * configured guild/owner IDs and rejects any channel present in
   * `publicChannelIds`.
   */
  adminMode?: boolean;
  /**
   * Channel/category IDs that must not be deleted, locked, or stripped of
   * permissions during this admin turn (the active admin channel/thread, its
   * parent private channel, and its parent category).
   */
  adminProtectedChannelIds?: string[];
  /**
   * Read-only Discord REST results gathered by the Runtime across continuation
   * hops for this turn (ADR-002 compliant: the Worker never holds a Discord
   * token or calls back to the Runtime).
   */
  adminReadResults?: DiscordReadResult[];
  /**
   * True for internal read-proxy continuation hops of the same user turn, so
   * the Worker skips charging an extra 24h budget reservation.
   */
  adminContinuation?: boolean;
  /**
   * Read-hop accounting for an admin turn, set by the Runtime on every call
   * of the turn (hop 0 included). The Worker states it to the model and, when
   * no hops remain, withholds `discord_api_read` so the model answers with
   * what it has instead of the turn failing (ADR-016 amendment).
   */
  adminReadBudget?: AdminReadBudget;
}

/** Hop and read accounting of one admin turn's Runtime-proxied Discord reads. */
export interface AdminReadBudget {
  /** Read hops already executed this turn (0 on the first call). */
  hop: number;
  /** Hard ceiling of read hops for the turn. */
  maxHops: number;
  /** Individual reads executed so far this turn. */
  readsUsed: number;
  /** Most reads one hop may carry. */
  maxReadsPerHop: number;
  /** Set when the Runtime closes reads early, e.g. the turn's wall-clock allowance ran out. */
  closedReason?: "deadline";
}

/** Hard ceiling of Runtime-proxied read hops within one admin turn (ADR-016 amendment). */
export const ADMIN_MAX_READ_HOPS = 20;

/** Most reads one hop may carry; extra tool calls in a hop are dropped. */
export const ADMIN_MAX_READS_PER_HOP = 10;

/** Most pages one `discord_api_read` of a channel's messages may follow (100 messages each). */
export const ADMIN_MAX_MESSAGE_PAGES = 10;

export interface GenerationUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  durationMs: number;
}

export type GenerationResult =
  | {
      status: "completed";
      requestId: string;
      reply: string;
      usage: GenerationUsage;
      /** Citation sources captured from search tool invocations, in the
       * order the model saw them; `index` matches inline [n] markers. */
      sources: GenerationSource[];
      /** Changes to the guild's shared memory that the model proposed via the
       * memory_save / memory_delete tools, awaiting the user's button
       * confirmation (ADR-013 amendment). The Runtime posts one confirmation
       * card and executes nothing until confirmed. */
      guildMemoryProposals?: GuildMemoryProposal[];
      /** A server persona change the model proposed via the soul_update tool,
       * awaiting the user's button confirmation. The Runtime posts one
       * confirmation card and executes nothing until confirmed. */
      soulProposal?: SoulProposal;
      /**
       * The question the run stopped on (`ask_user`): the Runtime posts it as
       * a card with one button per option, and the turn ends there. `reply`
       * is whatever the model said before asking — possibly nothing.
       */
      askPrompt?: AskUserPrompt;
      /**
       * The run paused the thread it answered in (`thread_pause`): un-summoned
       * messages there no longer reach the bot until someone summons it again.
       */
      threadDeactivated?: boolean;
      /**
       * The run redid the conversation's last reply (`retry_last_reply`). The
       * Runtime marks the message that asked for it as a `retryRequest` in
       * later history, so the next retry can walk back to the question.
       */
      retriedLastReply?: boolean;
      /**
       * Read-only Discord REST queries requested by the model during an admin
       * turn. When present, the Runtime executes them locally with its Discord
       * token (after verifying target-guild scope) and posts a continuation
       * request carrying `adminReadResults` instead of posting a reply yet.
       */
      discordReadRequests?: DiscordReadRequest[];
      /**
       * Frozen, D1-persisted server administration plan proposed during an
       * admin turn. Nothing executes until the configured owner approves its
       * confirmation card (with Modal confirmation for high-risk plans).
       */
      adminActionPlan?: AdminActionPlan;
    }
  | {
      status: "rejected";
      requestId: string;
      code: "duplicate" | "budget_exceeded";
    }
  | {
      status: "error";
      requestId: string;
      code: string;
      message: string;
      retryable: boolean;
    };

/** One citation source, numbered in the order the model saw them. */
export interface GenerationSource {
  index: number;
  title: string;
  url: string;
}

// ── Ask User (staged confirmation, ADR-003 amendment) ─────────────────────

/** One answer a question card offers as a native Discord button. */
export interface AskUserOption {
  /** Tells the chosen option apart inside its prompt: ASCII letters, digits, and hyphens, at most 24 characters. */
  id: string;
  /** The button's text, at most 80 characters (Discord's button label limit). */
  label: string;
}

/**
 * A question the model stopped on instead of answering, for the triggering
 * user to settle before the next turn. Nothing is stored while it waits: the
 * user's choice returns as the next generation's message.
 */
export interface AskUserPrompt {
  /** Id the card's buttons carry and the continuation is keyed by. */
  id: string;
  /** At most 500 characters. */
  question: string;
  /** Two to four answers, the first rendered as the primary button. */
  options: AskUserOption[];
  /** Extra detail shown under the question, at most 500 characters. */
  contextNote?: string;
}

// ── Thread Sessions (ADR-003 amendment) ───────────────────────────────────

/**
 * The Worker's record of one thread the bot was summoned in: whether it
 * follows the thread's un-summoned messages, and which question cards in it
 * still await an answer. It holds ids and flags only — never message text.
 */
export interface ThreadSession {
  threadId: string;
  guildId: string;
  parentChannelId: string;
  /** True while un-summoned messages in the thread summon the bot. */
  active: boolean;
  /** Messages ids of the question cards posted in the thread and not yet answered. */
  pendingCardIds: string[];
}

/**
 * Read or change a thread's session. Every op names the thread's guild, and
 * the Worker acts on the row only when both match: a guild can neither read
 * nor change another guild's thread state. `upsert` and `set_active` create
 * the row when the thread has none; the card ops act on an existing row only.
 */
export type ThreadSessionRequest =
  | { op: "get"; threadId: string; guildId: string }
  /** Registers a thread and makes the bot follow it; an existing row keeps its cards. */
  | {
      op: "upsert";
      threadId: string;
      guildId: string;
      parentChannelId: string;
      /** The user whose summon started or resumed the thread. */
      createdBy: string;
    }
  | {
      op: "set_active";
      threadId: string;
      guildId: string;
      parentChannelId: string;
      createdBy: string;
      active: boolean;
    }
  | { op: "add_card"; threadId: string; guildId: string; cardMessageId: string }
  /** Forgets the listed cards; cards that could not be deleted from Discord stay listed, to be cleaned up by a later turn. */
  | { op: "clear_cards"; threadId: string; guildId: string; clearedIds: string[] };

/** The session as it stands after the op; `session` is null when no row is (or came) involved. */
export type ThreadSessionResponse =
  | { status: "ok"; session: ThreadSession | null }
  | { status: "error"; code: "invalid_body" | "thread_state_failed" };

/** One recent thread message handed to the Layer 2 relevance gate. */
export interface ThreadGateMessage {
  authorName: string;
  isBot: boolean;
  text: string;
}

/**
 * Ask the Worker's lightweight semantic gate whether an ambiguous un-summoned
 * message in a followed multi-participant thread is addressed to the bot
 * rather than human-to-human side-talk (ADR-003 amendment).
 */
export interface ThreadShouldReplyRequest {
  scopeId: string;
  channelId: string;
  parentChannelId?: string | null;
  messageId: string;
  userDisplayName: string;
  content: string;
  /** True when the candidate message carries file/image attachments. */
  hasAttachments?: boolean;
  /** Recent thread messages before the candidate message, oldest first (at most 10). */
  recentMessages: ThreadGateMessage[];
  /** True when the bot has an unanswered ask_user card waiting for another participant. */
  pendingQuestionForOther?: boolean;
}

export type ThreadShouldReplyResponse =
  | { status: "ok"; shouldReply: boolean }
  | { status: "error"; code: "invalid_body" | "gate_failed" };

// ── Usage ─────────────────────────────────────────────────────────────────

/** One tool and its invocation count over the usage window. */
export interface UsageToolCount {
  tool: string;
  count: number;
}

/** Aggregated usage for one subject (a user or a guild) over the window. */
export interface UsageSubjectSummary {
  /** Deduped trigger messages processed (one `interactions` row each). */
  messages: number;
  /** Interactions that completed with a reply. */
  generations: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Most-invoked tools in the window, count descending. */
  topTools: UsageToolCount[];
}

/** Rolling-window usage for the requesting user and their guild. */
export interface UsageSummary {
  windowMs: number;
  user: UsageSubjectSummary;
  guild: UsageSubjectSummary;
}

export type UsageSummaryResponse =
  | ({ status: "ok" } & UsageSummary)
  | { status: "error"; code: string };

// ── User Memory ───────────────────────────────────────────────────────────

export type MemoryCategory = "persona" | "preference" | "fact";

export interface UserMemory {
  category: MemoryCategory;
  key: string;
  value: string;
  updatedAt: number;
}

/**
 * The channel a memory operation runs in, as the source channel policy sees
 * it (ADR-020): a write is tagged with this channel — a thread's parent for a
 * thread — and a read returns only the entries whose source this channel may
 * read. `sourceChannelIds` is the Runtime's resolution of the policy, as on a
 * {@link GenerationRequest}.
 */
export interface MemoryWhere {
  /** Guild id, or `"dm"`. */
  scopeId: string;
  channelId: string;
  parentChannelId?: string | null;
  sourceChannelIds?: string[];
}

/**
 * A `/persona`, `/preference`, or `/memory` command. `where` is the channel
 * the command ran in: `get` and the entries `set` and `clear` answer with are
 * those this channel may read, and `set` tags its entry with it. `clear`
 * removes the user's matching entries wherever they were written — removing
 * shows nothing. Without `where`, no entry is answered, and a `set` writes an
 * untagged entry, readable only where the policy opens the whole guild.
 */
export type MemoryRequest =
  | { op: "get"; userId: string; where?: MemoryWhere }
  | {
      op: "set";
      userId: string;
      category: MemoryCategory;
      key: string;
      value: string;
      where?: MemoryWhere;
    }
  | {
      op: "clear";
      userId: string;
      category?: MemoryCategory;
      key?: string;
      where?: MemoryWhere;
    };

export type MemoryResponse =
  | { status: "ok"; memories: UserMemory[] }
  | { status: "error"; code: string };

// ── Guild Memory (shared server knowledge, ADR-013 amendment) ─────────────

/** Category of a shared-memory entry; persona stays a per-user concept. */
export type GuildMemoryCategory = "fact" | "preference";

export interface GuildMemory {
  category: GuildMemoryCategory;
  key: string;
  value: string;
  updatedAt: number;
}

/**
 * One change to a guild's shared memory that the model proposed during a
 * generation. Nothing is written during generation: the proposal travels back
 * inside the generation result, and only the Runtime's button-confirmed call
 * to `/internal/v1/memory/guild/apply` executes it.
 */
export type GuildMemoryProposal =
  | {
      /** Client-side id for matching confirmation results back to proposals. */
      id: string;
      scope: "guild";
      /** The guild whose shared memory changes. Never `"dm"`. */
      guildId: string;
      action: "save";
      category: GuildMemoryCategory;
      /** Stable entry key; the save upserts the guild's entry under it. */
      key: string;
      /** The new content, normalized and shown to the user verbatim. */
      value: string;
    }
  | {
      id: string;
      scope: "guild";
      guildId: string;
      action: "delete";
      /** Omit to remove the key in both categories. */
      category?: GuildMemoryCategory;
      /** Entries under this key are removed. */
      key: string;
    };

/** Apply user-confirmed proposals against `guild_memory` (button-gated). */
export type GuildMemoryApplyRequest = {
  /** The confirmed proposals of one confirmation card, forwarded verbatim. */
  proposals: GuildMemoryProposal[];
  /** Id of the user who confirmed them; recorded as each entry's `updated_by`. */
  updatedBy: string;
  /**
   * The channel the confirmation card was posted in: saves are tagged with
   * it, and deletes reach only entries it may read (ADR-020). Without it,
   * saves are untagged and deletes reach nothing.
   */
  where?: MemoryWhere;
};

export type GuildMemoryApplyResponse =
  | {
      status: "ok";
      /** One outcome per request proposal, request order preserved. */
      results: Array<{ id: string; ok: boolean; code?: string }>;
    }
  | { status: "error"; code: string };

// ── Soul (bot persona & voice) ────────────────────────────────────────────

/**
 * One soul change the model proposed during a generation. Nothing is written
 * during generation: the proposal travels back inside the generation result
 * and only the Runtime's button-confirmed call to `/internal/v1/soul/apply`
 * executes it.
 */
export interface SoulProposal {
  /** Client-side id; the Runtime keys its pending confirmation by it. */
  id: string;
  /** Scope the new soul applies to: a guild id. Never `"dm"`. */
  scopeId: string;
  /** The complete new soul text; it replaces the scope's current soul. */
  content: string;
  /** One-line description of the change, shown on the confirmation card. */
  summary: string;
}

/** Apply a user-confirmed soul proposal (button-gated). */
export type SoulApplyRequest = {
  /** The confirmed proposal, forwarded verbatim. */
  proposal: SoulProposal;
  /** Id of the user who confirmed it; recorded as the soul's `updated_by`. */
  updatedBy: string;
};

export type SoulApplyResponse =
  | { status: "ok"; scopeId: string }
  | { status: "error"; code: string };

// ── User Settings ─────────────────────────────────────────────────────────

/** UI language for runtime-rendered notices. Chat replies are NOT affected. */
export type UiLanguage = "zh" | "en";

/** Per-user opt-in flags (ADR-011 DM chat, ADR-012 auto memory). Default OFF. */
export interface UserSettings {
  chatOptin: boolean;
  learnOptin: boolean;
  /** When the opt-in was last enabled; null while off or never enabled. */
  chatOptinAt: number | null;
  learnOptinAt: number | null;
  /** UI language for bot notices; defaults to zh. */
  language: UiLanguage;
}

export type SettingsRequest =
  | { op: "get"; userId: string }
  | {
      op: "set";
      userId: string;
      /** Enable (`true`) or disable (`false`) DM chat; omit to leave unchanged. */
      chatOptin?: boolean;
      /** Enable (`true`) or disable (`false`) auto memory; omit to leave unchanged. */
      learnOptin?: boolean;
      /** Set the UI language for notices; omit to leave unchanged. */
      language?: UiLanguage;
    };

export type SettingsResponse =
  | { status: "ok"; settings: UserSettings }
  | { status: "error"; code: string };

// ── Context Clear ─────────────────────────────────────────────────────────

export interface ContextClearRequest {
  userId: string;
  scopeId: string;
  containerId: string;
  /** `user` = this user in this container; `channel` = all users in this container; `all` = this user everywhere. */
  scope: "user" | "channel" | "all";
  /** If set, only clear messages older than `Date.now() - beforeMs`. */
  beforeMs?: number;
}

export type ContextClearResult =
  | { status: "ok"; cleared: number }
  | { status: "error"; code: string };

// ── Context Truncate / Restore (ADR-014) ──────────────────────────────────

/** Push an undo-able truncation: messages older than now leave context. */
export interface ContextTruncateRequest {
  userId: string;
  scopeId: string;
  containerId: string;
}

export type ContextTruncateResult =
  | { status: "ok"; truncatedAt: number; remainingUndos: number }
  | { status: "error"; code: string };

/** Pop the newest undo-able truncation; never crosses a hard-reset floor. */
export interface ContextRestoreRequest {
  userId: string;
  scopeId: string;
  containerId: string;
}

export type ContextRestoreResult =
  | { status: "ok"; restored: boolean; remainingUndos: number }
  | { status: "error"; code: string };

// ── Guild Message History Index (90-day, FTS5) ────────────────────────────

/**
 * One message of an allowed public guild channel as the Runtime indexes it.
 * DMs are never indexed, and a message carries text.
 */
export interface IndexedMessageUpsert {
  messageId: string;
  channelId: string;
  /** Parent channel id when `channelId` is a thread, else null. */
  parentChannelId: string | null;
  authorId: string;
  authorName: string;
  isBot: boolean;
  content: string;
  /** Id of the message this one replies to, else null. */
  replyToId: string | null;
  /** Epoch ms the message was sent on Discord. */
  createdAt: number;
  /** Epoch ms of the last edit the Runtime saw. */
  updatedAt: number;
}

/**
 * Batched message changes of one guild: messages to add or re-index, and ids
 * of deleted messages. At most 50 `upserts` and 100 `deletes` per request.
 */
export interface MessageIngestRequest {
  guildId: string;
  upserts: IndexedMessageUpsert[];
  deletes: string[];
  /**
   * The Discord messages a stored bot turn was posted as (ADR-017), reported
   * after posting. They keep the chunks' gateway echo out of the index and let
   * a deleted chunk remove the turn. A link for a turn the Worker did not
   * store changes nothing.
   */
  botReplies?: BotReplyLink[];
}

/** One generation's reply as posted: the prompt it answered and the messages it became. */
export interface BotReplyLink {
  triggerMessageId: string;
  /** At most 10 message ids, head chunk first. */
  replyMessageIds: string[];
}

export type MessageIngestResponse =
  | {
      status: "ok";
      upserted: number;
      deleted: number;
      /** Upserts left unstored: malformed, textless, already expired, or an id another guild owns. */
      rejected: number;
      /** Expired messages removed from the index by this request. */
      pruned: number;
    }
  | { status: "error"; code: "invalid_body" | "ingest_failed" };

// ── Server Administration (Owner-Approved, ADR-002 Compliant) ─────────────

/** One read-only Discord REST v10 query the Worker asks the Runtime to run. */
export interface DiscordReadRequest {
  id: string;
  /** Normalized Discord REST v10 path starting with `/`, without query string. */
  path: string;
  /** Optional query parameters appended by the Runtime. */
  query?: Record<string, string>;
  /**
   * Paged read of `/channels/:id/messages`: the Runtime follows `before`
   * cursors for up to `maxPages` pages of 100, stopping early at `since`,
   * and answers one compact transcript. Rejected for any other path.
   */
  paging?: { maxPages: number; sinceMs?: number };
}

/** Result of one Runtime-executed read-only Discord REST v10 query. */
export interface DiscordReadResult {
  id: string;
  path: string;
  query?: Record<string, string>;
  /** Echo of the request's paging, so the Worker can recognize a repeated read. */
  paging?: DiscordReadRequest["paging"];
  ok: boolean;
  status?: number;
  data?: unknown;
  error?: string;
}

export type AdminHttpMethod = "POST" | "PATCH" | "PUT" | "DELETE";

export type AdminRiskLevel = "standard" | "high";

export type AdminPlanStatus =
  | "pending"
  | "executing"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired";

/**
 * One frozen Discord REST v10 write operation inside an {@link AdminActionPlan}.
 * The approval card renders directly from this structure, and the Runtime
 * executes these exact fields verbatim after owner approval — never re-invoking
 * the model.
 */
export interface AdminRestOperation {
  id: string;
  /** Structured action tag (e.g. `channel.update`, `role.assign`, `rest.custom`). */
  actionType: string;
  /** Deterministic human-readable summary derived from the exact operation fields. */
  description: string;
  method: AdminHttpMethod;
  /** Normalized Discord REST v10 path starting with `/`. */
  path: string;
  /** Optional JSON body sent verbatim to Discord REST v10. */
  body?: Record<string, unknown> | Array<Record<string, unknown>>;
  /** Optional short reason included in `X-Audit-Log-Reason`. */
  auditReason?: string;
  /** Risk classification assigned deterministically by code. */
  risk: AdminRiskLevel;
  /** Machine-readable reasons why this operation was classified high risk. */
  riskReasons?: string[];
}

/** A frozen, auditable server administration plan awaiting owner approval. */
export interface AdminActionPlan {
  id: string;
  guildId: string;
  channelId: string;
  ownerUserId: string;
  summary: string;
  operations: AdminRestOperation[];
  risk: AdminRiskLevel;
  /** Hex SHA-256 over canonical JSON of `{ guildId, ownerUserId, operations }`. */
  payloadHash: string;
  createdAt: number;
  expiresAt: number;
}

/** Per-step execution outcome recorded after the Runtime runs a claimed plan. */
export interface AdminStepResult {
  id: string;
  status: "succeeded" | "failed" | "skipped";
  httpStatus?: number;
  error?: string;
}

export interface AdminPlanGetRequest {
  planId: string;
  guildId: string;
  ownerUserId: string;
}

export type AdminPlanGetResponse =
  | { status: "ok"; plan: AdminActionPlan; planStatus: AdminPlanStatus }
  | { status: "error"; code: "invalid_body" | "not_found" | "not_owner" | "plan_failed" };

export interface AdminPlanClaimRequest {
  planId: string;
  guildId: string;
  ownerUserId: string;
  /** When known (in-memory card), verified against the persisted hash. */
  payloadHash?: string;
}

export type AdminPlanClaimResponse =
  | { status: "ok"; plan: AdminActionPlan }
  | {
      status: "error";
      code:
        | "invalid_body"
        | "not_found"
        | "not_owner"
        | "expired"
        | "already_settled"
        | "hash_mismatch"
        | "plan_failed";
    };

export interface AdminPlanCompleteRequest {
  planId: string;
  guildId: string;
  ownerUserId: string;
  outcome: "completed" | "failed";
  results: AdminStepResult[];
}

export type AdminPlanCompleteResponse =
  | { status: "ok" }
  | { status: "error"; code: "invalid_body" | "not_found" | "plan_failed" };

export interface AdminPlanCancelRequest {
  planId: string;
  guildId: string;
  ownerUserId: string;
}

export type AdminPlanCancelResponse =
  | { status: "ok"; cancelled: boolean }
  | { status: "error"; code: "invalid_body" | "not_owner" | "plan_failed" };

// ── Health ────────────────────────────────────────────────────────────────

export interface HealthResponse {
  status: "ok";
  timestamp: number;
}
