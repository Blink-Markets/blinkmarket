import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// Conventions that AGENTS.md and CONTRIBUTING.md used to state only in prose. Each test names the
// rule it enforces, so a failure explains what to change.

const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter((path) => path !== "" && existsSync(path));

const readText = (path: string): string => readFileSync(path, "utf8");

// --- English-only internal markdown -------------------------------------------------------

// Legacy research files written entirely in Chinese. The list only shrinks: translate or delete a
// file, then remove its entry.
const legacyChineseMarkdown = [
  "docs/superpowers/specs/2026-11-17-long-horizon-review/mechanism-prior-art-sources.md",
  "docs/superpowers/specs/2026-11-17-long-horizon-review/participant-review-report.md",
  "docs/superpowers/specs/2026-11-17-long-horizon-review/prediction-markets-and-agent-commerce.md",
  "docs/superpowers/specs/2026-11-17-long-horizon-review/reopened-decisions-proposals.md",
];

const hanPattern = /\p{Script=Han}/u;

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

function chineseLines(text: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = [];
  let fence: string | undefined;
  text.split("\n").forEach((raw, index) => {
    const marker = /^\s*(```+|~~~+)/.exec(raw)?.[1];
    if (marker !== undefined) {
      if (fence === undefined) fence = marker[0]!;
      else if (marker[0] === fence) fence = undefined;
      return;
    }
    if (fence !== undefined || /^\s*>/.test(raw)) return;
    if (hanPattern.test(withoutAllowedChinese(raw))) {
      found.push({ line: index + 1, text: raw.trim().slice(0, 80) });
    }
  });
  return found;
}

test("internal markdown is English; Chinese appears only in quotes, code, blockquotes and zh-TW links", () => {
  const markdown = trackedFiles.filter(
    (path) => path.endsWith(".md") && !path.endsWith(".zh-TW.md"),
  );
  assert.ok(markdown.length > 50, `markdown files found: ${markdown.length}`);
  const offences: string[] = [];
  for (const path of markdown) {
    if (legacyChineseMarkdown.includes(path)) continue;
    for (const hit of chineseLines(readText(path))) {
      offences.push(`${path}:${hit.line}: ${hit.text}`);
    }
  }
  assert.deepEqual(
    offences,
    [],
    "Internal docs are written in English only (AGENTS.md, project conventions). Translate the " +
      "text, or put it in a zh-TW companion file, a quote or a code span.",
  );
});

test("the legacy Chinese allowlist only shrinks", () => {
  for (const path of legacyChineseMarkdown) {
    assert.ok(trackedFiles.includes(path), `${path} no longer exists: remove its allowlist entry`);
    assert.ok(
      hanPattern.test(readText(path)),
      `${path} has no Chinese text left: remove its allowlist entry`,
    );
  }
});

test("the Chinese-text scanner skips code, quotes, blockquotes and zh-TW links but not prose", () => {
  const scan = (text: string) => chineseLines(text).map((hit) => hit.line);
  assert.deepEqual(scan("plain \u4e2d\u6587 prose"), [1]);
  assert.deepEqual(scan("a `\u4e2d` code span"), []);
  assert.deepEqual(scan('a "\u4e2d" quote and \u201c\u4e2d\u201d and \u300c\u4e2d\u300d'), []);
  assert.deepEqual(scan("see [\u4e2d\u6587](README.zh-TW.md) here"), []);
  assert.deepEqual(scan("> \u4e2d\u6587 blockquote"), []);
  assert.deepEqual(scan("```\n\u4e2d\u6587\n```\n\u4e2d\u6587"), [4]);
  assert.deepEqual(scan("it's \u4e2d\u6587 and it's"), [1]);
});

// --- No machine-specific paths --------------------------------------------------------------

// A home directory path starting at a word boundary. `apps/web/components/home/` must not match:
// the path has to begin the line or follow whitespace, a quote, a backtick, "(" or "=".
const homePath =
  /(?:^|[\s"'`(=])(?:\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\)/i;

test("tracked text files hold no absolute home paths", () => {
  const offences: string[] = [];
  for (const path of trackedFiles) {
    if (path === "pnpm-lock.yaml") continue;
    const buffer = readFileSync(path);
    if (buffer.includes(0)) continue;
    buffer
      .toString("utf8")
      .split("\n")
      .forEach((line, index) => {
        if (homePath.test(line)) offences.push(`${path}:${index + 1}`);
      });
  }
  assert.deepEqual(
    offences,
    [],
    "Tracked files never describe a particular machine or account: replace the absolute home " +
      "path with a repository-relative path or a placeholder.",
  );
});

test("the home-path pattern matches host paths but not repository paths", () => {
  assert.ok(homePath.test("cd /home/someone/project"));
  assert.ok(homePath.test("path=/Users/someone/work"));
  assert.ok(homePath.test('"C:\\Users\\Someone\\x"'));
  assert.ok(homePath.test("(/home/someone/x)"));
  assert.ok(!homePath.test("apps/web/components/home/Hero.tsx"));
  assert.ok(!homePath.test("see ./home/x/y"));
});

// --- Shipped migrations are forward-only ----------------------------------------------------

const migrationDirectory = "packages/adapters/migrations";

// The same file selection and hash the migration runner records (packages/adapters/src/migrations.ts).
function migrationChecksums(): Record<string, string> {
  const checksums: Record<string, string> = {};
  for (const name of readdirSync(migrationDirectory)
    .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
    .sort()) {
    const sql = readFileSync(join(migrationDirectory, name), "utf8");
    checksums[name] = createHash("sha256").update(sql).digest("hex");
  }
  return checksums;
}

test("every migration matches its pinned checksum; shipped migrations are forward-only", () => {
  const locked = JSON.parse(
    readText(join(migrationDirectory, "checksums.json")),
  ) as Record<string, string>;
  const actual = migrationChecksums();
  const advice =
    "Shipped migrations are forward-only: a database that applied one records its checksum and " +
    "the runner refuses a changed file. Add a new migration instead of editing a shipped one, " +
    "then pin the new file in checksums.json.";
  for (const name of Object.keys(actual)) {
    assert.ok(name in locked, `${name} is not in checksums.json. ${advice}`);
  }
  for (const name of Object.keys(locked)) {
    assert.ok(name in actual, `${name} is locked but missing from the directory. ${advice}`);
  }
  for (const [name, checksum] of Object.entries(actual)) {
    assert.equal(locked[name], checksum, `${name} changed after it was pinned. ${advice}`);
  }
  assert.deepEqual(Object.keys(locked), Object.keys(locked).sort(), "checksums.json is sorted");
});

// --- Source-exported packages ---------------------------------------------------------------

// These packages expose TypeScript source to the web bundler, so every export target is a real .ts file.
function stringTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(stringTargets);
  }
  return [];
}

for (const name of ["domain", "schemas", "client"]) {
  test(`@blink/${name} exports only existing .ts files`, () => {
    const manifest = JSON.parse(readText(`packages/${name}/package.json`)) as {
      exports?: unknown;
      main?: string;
    };
    const targets = stringTargets(manifest.exports ?? manifest.main);
    assert.ok(targets.length > 0, `packages/${name}/package.json has no exports or main`);
    for (const target of targets) {
      assert.ok(
        target.endsWith(".ts"),
        `packages/${name} exports ${target}: source-exported packages must point at .ts files (Turbopack reads source, not emitted JS)`,
      );
      assert.ok(existsSync(join(`packages/${name}`, target)), `packages/${name} exports a missing file: ${target}`);
    }
  });
}
