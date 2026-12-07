const DEFAULT_MAX_CHARS = 12_000;

function stripMarkdownLinks(input: string): string {
  let out = "";
  let index = 0;

  while (index < input.length) {
    const isImage = input[index] === "!" && input[index + 1] === "[";
    const bracketStart = isImage ? index + 1 : input[index] === "[" ? index : -1;
    if (bracketStart === -1) {
      out += input[index];
      index += 1;
      continue;
    }

    const bracketEnd = input.indexOf("]", bracketStart + 1);
    if (bracketEnd === -1 || input[bracketEnd + 1] !== "(") {
      out += input[index];
      index += 1;
      continue;
    }

    let cursor = bracketEnd + 2;
    let depth = 1;
    while (cursor < input.length && depth > 0) {
      const ch = input[cursor];
      if (ch === "\\" && cursor + 1 < input.length) {
        cursor += 2;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      cursor += 1;
    }

    if (depth !== 0) {
      out += input[index];
      index += 1;
      continue;
    }

    if (!isImage) {
      out += input.slice(bracketStart + 1, bracketEnd);
    }
    index = cursor;
  }

  return out;
}

export function prepareTextForSpeech(markdown: string, maxChars = DEFAULT_MAX_CHARS): string {
  let text = markdown.replace(/\r\n?/g, "\n");

  text = text.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, "\n");
  text = text.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*$/gm, "\n");

  const inlineCodeSpans: Array<string> = [];
  text = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    const token = `\u0000CODE_${inlineCodeSpans.length}\u0000`;
    inlineCodeSpans.push(code);
    return token;
  });

  text = stripMarkdownLinks(text);
  text = text.replace(/^[ \t]*([-*_]){3,}[ \t]*$/gm, "");
  text = text.replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$/gm, "");
  text = text.replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_match, row: string) =>
    row
      .split("|")
      .map((cell) => cell.trim())
      .filter(Boolean)
      .join(", "),
  );
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
  text = text.replace(/^[ \t]*>[ \t]?/gm, "");
  text = text.replace(/^[ \t]*[-*+][ \t]+/gm, "");
  text = text.replace(/^[ \t]*\d+\.[ \t]+/gm, "");
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, "");
  text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
  text = text.replace(/(~~)(.*?)\1/g, "$2");
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?;:]|$)/g, "$1$2");
  text = text.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?;:]|$)/g, "$1$2");
  text = text.replace(/\b(?:(?:https?|file):\/\/|mailto:)[^\s<>]+/gi, (rawUrl) => {
    const trailingPunctuation = rawUrl.match(/[.,!?;:]+$/)?.[0] ?? "";
    return trailingPunctuation;
  });

  text = text.replace(/\u0000CODE_(\d+)\u0000/g, (_match, idx: string) => {
    return inlineCodeSpans[Number(idx)] ?? "";
  });

  text = text
    .split("\n")
    .map((line) =>
      line
        .replace(/[ \t]+/g, " ")
        .replace(/[ \t]+([.,!?;:])/g, "$1")
        .trim(),
    )
    .filter(Boolean)
    .join("\n");

  if (text.length <= maxChars) return text;

  const sliced = text.slice(0, maxChars);
  const boundary = Math.max(
    sliced.lastIndexOf(". "),
    sliced.lastIndexOf("! "),
    sliced.lastIndexOf("? "),
    sliced.lastIndexOf("\n"),
  );
  return (boundary > maxChars * 0.6 ? sliced.slice(0, boundary + 1) : sliced.trimEnd()).trim();
}
