// The English-only scanner for Markdown, used on the tracked documents
// (tests/repo-conventions.test.ts) and on pull request descriptions (check-pr-description.ts).

export const hanPattern = /\p{Script=Han}/u;

// Text that may stay in Chinese inside an English document: a link to a zh-TW companion, inline
// code, and quoted words (quoted user words, literal product copy).
function withoutAllowedChinese(line: string): string {
  return line
    .replace(/\[[^\]]*\]\([^)]*\.zh-TW\.md[^)]*\)/g, "")
    .replace(/(`+)[^`]*\1/g, "")
    .replace(/"[^"]*"/g, "")
    .replace(/\u201c[^\u201d]*\u201d/g, "")
    .replace(/\u300c[^\u300d]*\u300d/g, "")
    .replace(/(?<![\p{L}\p{N}])'[^']*'(?![\p{L}\p{N}])/gu, "");
}

export function chineseLines(text: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = [];
  let fence: { char: string; length: number } | undefined;
  text.split("\n").forEach((raw, index) => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw);
    if (marker !== null) {
      const run = marker[1]!;
      if (fence === undefined) {
        fence = { char: run[0]!, length: run.length };
        return;
      }
      // A closing fence uses the same character, is at least as long as the opening one and
      // carries no text after it; any other fence-looking line is content of the open block.
      if (run[0] === fence.char && run.length >= fence.length && marker[2]!.trim() === "") {
        fence = undefined;
      }
      return;
    }
    if (fence !== undefined || /^\s*>/.test(raw)) return;
    if (hanPattern.test(withoutAllowedChinese(raw))) {
      found.push({ line: index + 1, text: raw.trim().slice(0, 80) });
    }
  });
  return found;
}
