import type { GenerationRequest } from "@xenoblade/contracts";

/**
 * Deterministic check for replies that drift into a script nobody in the
 * conversation wrote (DeepSeek V4.x Flash switching to Korean or Russian
 * mid-reply). Han and Latin are always allowed: Chinese is this server's
 * default, and Latin carries names, code identifiers, and English terms.
 */
const GUARDED_SCRIPTS = ["hangul", "kana", "cyrillic", "arabic", "thai", "devanagari"] as const;

export type GuardedScript = (typeof GUARDED_SCRIPTS)[number];

const SCRIPT_PATTERNS: Record<GuardedScript, RegExp> = {
  hangul: /\p{Script=Hangul}/gu,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/gu,
  cyrillic: /\p{Script=Cyrillic}/gu,
  arabic: /\p{Script=Arabic}/gu,
  thai: /\p{Script=Thai}/gu,
  devanagari: /\p{Script=Devanagari}/gu,
};

const SCRIPT_LANGUAGE: Record<GuardedScript, string> = {
  hangul: "Korean",
  kana: "Japanese",
  cyrillic: "Russian (Cyrillic)",
  arabic: "Arabic",
  thai: "Thai",
  devanagari: "Hindi (Devanagari)",
};

/** Letters of one foreign script a reply needs before it counts as drift, not a stray character. */
export const MIN_DRIFT_LETTERS = 4;

/**
 * Letters of a script a non-triggering history turn needs to make that script
 * part of the conversation language; the triggering message needs only one.
 */
const MIN_CONVERSATION_LETTERS = 4;

/** History turns, newest first, read for the conversation language. */
const CONVERSATION_TURNS = 20;

/**
 * Text a reply may legitimately carry in any language: code, quotations,
 * and URLs. Order matters — fenced blocks go before inline code.
 */
const EXEMPT_SPANS: readonly RegExp[] = [
  /```[\s\S]*?(?:```|$)/g,
  /`[^`\n]*`/g,
  /^[ \t]*>.*$/gm,
  /\]\([^)\s]*\)/g,
  /<[a-z][a-z0-9+.-]*:[^>\s]*>/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi,
  /“[^”\n]*”/g,
  /"[^"\n]*"/g,
  /「[^」\n]*」/g,
  /『[^』\n]*』/g,
  /«[^»\n]*»/g,
];

function stripExempt(text: string): string {
  let out = text;
  for (const pattern of EXEMPT_SPANS) out = out.replace(pattern, " ");
  return out;
}

function countScript(text: string, script: GuardedScript): number {
  return text.match(SCRIPT_PATTERNS[script])?.length ?? 0;
}

/** Scripts the reply may use beyond Han and Latin, from who said what in the conversation. */
export function allowedScripts(
  req: Pick<GenerationRequest, "content" | "history">,
): Set<GuardedScript> {
  const allowed = new Set<GuardedScript>();
  for (const script of GUARDED_SCRIPTS) {
    if (countScript(req.content, script) > 0) allowed.add(script);
  }
  // A bot turn may itself be earlier drift, so only people set the language.
  for (const turn of req.history.filter((m) => !m.isBot).slice(-CONVERSATION_TURNS)) {
    for (const script of GUARDED_SCRIPTS) {
      if (countScript(turn.text, script) >= MIN_CONVERSATION_LETTERS) allowed.add(script);
    }
  }
  return allowed;
}

export interface LanguageDrift {
  /** Letters per foreign script outside code, quotes, and URLs. */
  scripts: Partial<Record<GuardedScript, number>>;
  /** Sum of `scripts`: how bad the drift is, for picking the better of two replies. */
  foreignLetters: number;
}

/** The reply's drift into scripts outside `allowed`, or undefined when it has none worth acting on. */
export function detectLanguageDrift(
  reply: string,
  allowed: ReadonlySet<GuardedScript>,
): LanguageDrift | undefined {
  const prose = stripExempt(reply);
  const scripts: Partial<Record<GuardedScript, number>> = {};
  let foreignLetters = 0;
  let drifted = false;
  for (const script of GUARDED_SCRIPTS) {
    if (allowed.has(script)) continue;
    const letters = countScript(prose, script);
    if (letters === 0) continue;
    scripts[script] = letters;
    foreignLetters += letters;
    if (letters >= MIN_DRIFT_LETTERS) drifted = true;
  }
  return drifted ? { scripts, foreignLetters } : undefined;
}

/** The language a reply to `content` must be written in, named for the retry note. */
export function requiredLanguage(content: string): string {
  if (countScript(content, "kana") > 0) return "Japanese";
  if (/\p{Script=Han}/u.test(content)) return "Chinese";
  for (const script of GUARDED_SCRIPTS) {
    if (countScript(content, script) > 0) return SCRIPT_LANGUAGE[script];
  }
  if (/\p{Script=Latin}/u.test(content)) return "the language of the user's latest message";
  return "Chinese";
}

/** System note appended for the one retry after a drifted reply. */
export function languageRetryNote(content: string, drift: LanguageDrift): string {
  const drifted = GUARDED_SCRIPTS.filter((script) => drift.scripts[script] !== undefined)
    .map((script) => SCRIPT_LANGUAGE[script])
    .join(", ");
  return (
    `## Reply language (strict)\n` +
    `Your previous draft drifted into ${drifted}, which nobody in this conversation wrote. ` +
    `Write the entire reply in ${requiredLanguage(content)}, from the first sentence to the last. ` +
    "Do not switch language or script at any point. Only quoted material, code, and names may stay in their original language."
  );
}
