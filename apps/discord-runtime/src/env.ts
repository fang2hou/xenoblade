/**
 * Typed environment configuration for the Discord Runtime.
 *
 * Reads required and optional variables from `process.env`, validates that all
 * required keys are present and non-empty, and returns a normalized config
 * object. Call once at startup; a missing required variable throws and halts
 * the process.
 */

/** Valid Discord Snowflake pattern (17–20 decimal digits). */
const SNOWFLAKE_RE = /^\d{17,20}$/;

/** Owner-approved Discord server administration configuration (both required). */
export interface AdminRuntimeConfig {
  readonly guildId: string;
  readonly ownerUserId: string;
}

export interface EnvConfig {
  readonly discordBotToken: string;
  readonly discordApplicationId: string;
  readonly workerUrl: string;
  readonly internalApiToken: string;
  readonly mentionRoleIds: readonly string[];
  readonly healthPort: number;
  /** Optional owner-approved server administration scope; null/undefined disables it. */
  readonly admin?: AdminRuntimeConfig | null;
  /**
   * Context assembly of ADR-017: read a wider history window and re-read a
   * thread's parent context every turn. Mirrors the Worker's
   * `CONTEXT_ASSEMBLY`, which decides per guild how that history is used.
   */
  readonly contextAssembly?: boolean;
}

const REQUIRED_VARS = [
  "DISCORD_BOT_TOKEN",
  "DISCORD_APPLICATION_ID",
  "WORKER_URL",
  "INTERNAL_API_TOKEN",
] as const;

const DEFAULT_HEALTH_PORT = 8397;

/**
 * Load and validate the runtime environment. Throws when a required variable
 * is missing/blank or `HEALTH_PORT` is not a usable port number.
 */
export function loadEnv(): EnvConfig {
  const missing = REQUIRED_VARS.filter((name) => {
    const value = process.env[name];
    return value === undefined || value.trim() === "";
  });
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  // Normalize the Worker base URL by stripping any trailing slashes so endpoint
  // paths can be concatenated without producing `//`. The required-vars check
  // above guarantees WORKER_URL is present and non-empty.
  const workerUrl = process.env.WORKER_URL!.replace(/\/+$/, "");

  const mentionRoleIds = (process.env.MENTION_ROLE_IDS ?? "")
    .split(",")
    .map((role) => role.trim())
    .filter((role) => role.length > 0);

  const rawPort = process.env.HEALTH_PORT?.trim();
  const healthPort = rawPort ? Number.parseInt(rawPort, 10) : DEFAULT_HEALTH_PORT;
  if (!Number.isInteger(healthPort) || healthPort <= 0 || healthPort > 65535) {
    throw new Error(`Invalid HEALTH_PORT: ${String(process.env.HEALTH_PORT)}`);
  }

  const adminGuildId = process.env.ADMIN_GUILD_ID?.trim() ?? "";
  const adminOwnerUserId = process.env.ADMIN_OWNER_USER_ID?.trim() ?? "";
  let admin: AdminRuntimeConfig | null = null;
  if (adminGuildId !== "" || adminOwnerUserId !== "") {
    if (SNOWFLAKE_RE.test(adminGuildId) && SNOWFLAKE_RE.test(adminOwnerUserId)) {
      admin = { guildId: adminGuildId, ownerUserId: adminOwnerUserId };
    } else {
      console.log(
        JSON.stringify({
          event: "admin_config_incomplete",
          hasGuildId: SNOWFLAKE_RE.test(adminGuildId),
          hasOwnerUserId: SNOWFLAKE_RE.test(adminOwnerUserId),
        }),
      );
    }
  }

  // The required-vars check above guarantees every value read here is
  // present and non-empty.
  return {
    discordBotToken: process.env.DISCORD_BOT_TOKEN!,
    discordApplicationId: process.env.DISCORD_APPLICATION_ID!,
    workerUrl,
    internalApiToken: process.env.INTERNAL_API_TOKEN!,
    mentionRoleIds,
    healthPort,
    admin,
    contextAssembly: isContextAssemblyOn(process.env.CONTEXT_ASSEMBLY),
  };
}

/** `CONTEXT_ASSEMBLY` is on when set to anything but blank, `0`, `off`, or `false`. */
function isContextAssemblyOn(value: string | undefined): boolean {
  const raw = value?.trim().toLowerCase() ?? "";
  return raw !== "" && !["0", "off", "false"].includes(raw);
}
