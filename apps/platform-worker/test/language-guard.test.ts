import { describe, expect, it } from "vitest";
import type { HistoryMessage } from "@xenoblade/contracts";

import {
  allowedScripts,
  detectLanguageDrift,
  languageRetryNote,
  requiredLanguage,
} from "../src/language-guard";

function turn(text: string, isBot = false): HistoryMessage {
  return { id: "h", text, authorId: "a", authorName: "A", isBot, createdAt: 0 };
}

describe("allowedScripts", () => {
  it("allows any guarded script the triggering message uses", () => {
    expect(allowedScripts({ content: "这个用韩语怎么说：안녕", history: [] })).toEqual(
      new Set(["hangul"]),
    );
    expect(allowedScripts({ content: "怎么装？", history: [] }).size).toBe(0);
  });

  it("takes the conversation language from people, never from bot turns", () => {
    expect(
      allowedScripts({
        content: "?",
        history: [turn("Привет, как дела?"), turn("안녕하세요 여러분", true)],
      }),
    ).toEqual(new Set(["cyrillic"]));
  });
});

describe("detectLanguageDrift", () => {
  const none = new Set<never>();

  it("flags a meaningful run of a foreign script", () => {
    expect(detectLanguageDrift("好的。Спасибо за вопрос", none)).toEqual({
      scripts: { cyrillic: 15 },
      foreignLetters: 15,
    });
  });

  it("ignores stray letters below the threshold", () => {
    expect(detectLanguageDrift("π 和 й 不算", none)).toBeUndefined();
  });

  it("ignores code, quotes, and URLs", () => {
    const reply = [
      "代码：`привет()` 和",
      "```\nОшибка: файл не найден\n```",
      "> 원문 인용입니다",
      "他说“спасибо большое”，见 [链接](https://ru.wikipedia.org/wiki/Москва) 或 <https://ko.wikipedia.org/wiki/서울>",
      "韩语「안녕하세요」",
    ].join("\n");
    expect(detectLanguageDrift(reply, none)).toBeUndefined();
  });

  it("lets an allowed script through", () => {
    expect(detectLanguageDrift("はい、できます。", new Set(["kana"]))).toBeUndefined();
    expect(detectLanguageDrift("はい、できます。", none)?.scripts).toEqual({ kana: 6 });
  });
});

describe("languageRetryNote", () => {
  it("names the drifted and the required language", () => {
    const note = languageRetryNote("怎么装", { scripts: { hangul: 8 }, foreignLetters: 8 });
    expect(note).toMatch(/drifted into Korean/);
    expect(note).toMatch(/entire reply in Chinese/);
  });

  it("defaults to Chinese and recognizes Japanese", () => {
    expect(requiredLanguage("")).toBe("Chinese");
    expect(requiredLanguage("どうやって入れますか")).toBe("Japanese");
  });
});
