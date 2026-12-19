import { createHmac } from "node:crypto";

/**
 * A conversation's session id as the Provider API receives it: `xb_` plus 22
 * base64url characters of an HMAC over the container key. Branded so no raw
 * container key (Discord guild, channel, or DM channel id) can reach a model
 * request by mistake.
 */
export type SessionId = string & { readonly __brand: "SessionId" };

const SESSION_ID_PATTERN = /^xb_[A-Za-z0-9_-]{22}$/;

export function isSessionId(value: string): value is SessionId {
  return SESSION_ID_PATTERN.test(value);
}

/**
 * The session id of a conversation container: stable for the container, so
 * every call of one conversation shares it, and keyed, so Discord snowflakes
 * cannot be recovered from it by enumeration. Synchronous (`node:crypto`
 * under `nodejs_compat`), so deriving it never yields inside a deadline.
 */
export function conversationSessionId(
  env: { SESSION_ID_KEY?: string },
  containerId: string,
): SessionId {
  const secret = env.SESSION_ID_KEY?.trim();
  if (secret === undefined || secret === "") throw new Error("SESSION_ID_KEY is not configured");
  const digest = createHmac("sha256", secret).update(containerId).digest("base64url");
  const id = `xb_${digest.slice(0, 22)}`;
  if (!isSessionId(id)) throw new Error("session id derivation failed");
  return id;
}
