import { describe, expect, it } from "vite-plus/test";
import { prepareTextForSpeech } from "./ttsText.ts";

describe("prepareTextForSpeech", () => {
  it("strips fenced code blocks, links, formatting, and raw URLs", () => {
    const input = [
      "### Summary",
      "Check [app.py](file:///path/to/app.py) — **done** and `verified`.",
      "",
      "```bash",
      "npm test",
      "```",
      "",
      "See https://example.com/details for more.",
    ].join("\n");

    expect(prepareTextForSpeech(input)).toBe(
      "Summary\nCheck app.py — done and verified.\nSee for more.",
    );
  });

  it("drops embedded media markdown and table separator lines", () => {
    const input = [
      "![Audio](/tmp/sample.mp3)",
      "| Engine | Latency |",
      "| --- | --- |",
      "| Example | 120 ms |",
    ].join("\n");

    expect(prepareTextForSpeech(input)).toBe("Engine, Latency\nExample, 120 ms");
  });

  it("handles balanced link parentheses, URL trailing punctuation, mailto, and inline code syntax", () => {
    const input = [
      "Read [Rust](https://en.wikipedia.org/wiki/Rust_(programming_language)) and ![Shot](https://example.com/a_(1).png).",
      "Visit https://example.com/docs. Then email mailto:help@example.com!",
      "Keep `**bold**` and `_snake_case_` intact.",
    ].join("\n");

    expect(prepareTextForSpeech(input)).toBe(
      [
        "Read Rust and.",
        "Visit. Then email!",
        "Keep **bold** and _snake_case_ intact.",
      ].join("\n"),
    );
  });

  it("returns empty string for code-only messages", () => {
    expect(prepareTextForSpeech("```ts\nconst x = 1;\n```")).toBe("");
  });
});
