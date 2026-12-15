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
  // A longer fence stays open across shorter fence lines inside it.
  assert.deepEqual(scan("````md\n```\n\u4e2d\u6587\n```\n\u4e2d\u6587\n````\n\u4e2d\u6587"), [7]);
  // A fence of the other character, or one with text after it, does not close the block.
  assert.deepEqual(scan("```\n~~~\n\u4e2d\u6587\n```js\n\u4e2d\u6587\n```\n\u4e2d\u6587"), [7]);
});

// --- No machine-specific paths --------------------------------------------------------------

// A home directory path. It must follow the start of the line or a character that cannot be part
// of a path segment, so `apps/web/components/home/` and `./home/x` do not match, while `=`, `:`,
// `[`, `<`, `,` and `/` (as in `file:///`) in front of it do. The trailing slash is optional.
const homePath =
  /(?:^|[^A-Za-z0-9_.-])(?:\/home\/[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+)|[A-Za-z]:\\Users\\/i;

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
  // Samples are assembled at run time so that this file holds no literal home path itself.
  const home = "/ho" + "me/someone";
  const users = "/Us" + "ers/someone";
  const windows = "C:" + "\\Us" + "ers\\Someone";
  for (const sample of [
    `cd ${home}/project`,
    `path=${users}/work`,
    `"${windows}\\x"`,
    `(${home}/x)`,
    `PATH=a:${home}/bin`,
    `file://${users}/x`,
    `[${home}]`,
    `<${home}/x>`,
    `a,${home}/x`,
    `HOME=${home}`,
    `${home}/x`,
  ]) {
    assert.ok(homePath.test(sample), sample);
  }
  for (const sample of [
    "apps/web/components/home/Hero.tsx",
    "see ./home/x/y",
    "src/Users/x/y",
    "a.b/home/c",
    "home/x",
  ]) {
    assert.ok(!homePath.test(sample), sample);
  }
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

// Every DROP in a migration names its objects, so no migration uses CASCADE.
function withoutSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
}

test("the CASCADE finder ignores SQL comments", () => {
  assert.match(withoutSqlComments("DROP TABLE a cascade;"), /\bcascade\b/i);
  assert.doesNotMatch(withoutSqlComments("-- never CASCADE\n/* CASCADE */ DROP TABLE a;"), /\bcascade\b/i);
});

test("no migration uses CASCADE", () => {
  const offences = readdirSync(migrationDirectory)
    .filter((file) => file.endsWith(".sql"))
    .filter((file) =>
      /\bcascade\b/i.test(withoutSqlComments(readText(join(migrationDirectory, file)))),
    );
  assert.deepEqual(
    offences,
    [],
    "Every DROP in a migration names its objects: list the dependent objects instead of CASCADE.",
  );
});

// --- The REPLAY market-spec fixture can never pass as a LIVE spec ---------------------------

const replaySpecPath = "fixtures/replay/market-spec.json";

// Why a market spec could be mistaken for a live one: not marked REPLAY, a deadline still ahead,
// or a source or company that could exist.
function replaySpecProblems(spec: Record<string, unknown>, nowSeconds: number): string[] {
  const problems: string[] = [];
  if (spec.mode !== "REPLAY") problems.push(`mode is ${String(spec.mode)}, not REPLAY`);
  for (const field of ["closeAt", "proposalDeadline", "hardDeadline"]) {
    const value = spec[field];
    if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) >= nowSeconds) {
      problems.push(`${field} is not a time in the past`);
    }
  }
  const sources = Array.isArray(spec.sourceAllowlist) ? (spec.sourceAllowlist as unknown[]) : [];
  if (sources.length === 0) problems.push("sourceAllowlist is empty");
  for (const source of sources) {
    let host = "";
    try {
      host = new URL(String(source)).hostname;
    } catch {
      // An unparsable source stays an offence below.
    }
    if (host !== "example.com") problems.push(`source ${String(source)} is not on example.com`);
  }
  if (typeof spec.entityId !== "string" || !/^fixture-.*-not-real$/.test(spec.entityId)) {
    problems.push(`entityId ${String(spec.entityId)} is not a made-up fixture company`);
  }
  return problems;
}

const readReplaySpec = (): Record<string, unknown> =>
  JSON.parse(readText(replaySpecPath)) as Record<string, unknown>;

test("the REPLAY market-spec fixture is expired and names only example.com and a made-up company", () => {
  assert.deepEqual(
    replaySpecProblems(readReplaySpec(), Date.now() / 1000),
    [],
    `${replaySpecPath} must never pass as a LIVE market spec: keep it marked REPLAY, with every ` +
      "deadline in the past, only example.com sources and a company that does not exist.",
  );
});

test("the REPLAY fixture check rejects a spec that could pass as live", () => {
  const spec = readReplaySpec();
  const now = Date.now() / 1000;
  const future = String(Math.floor(now) + 86_400);
  const problems = (change: Record<string, unknown>) => replaySpecProblems({ ...spec, ...change }, now);
  assert.ok(problems({ mode: "LIVE" }).length > 0, "mode LIVE");
  for (const field of ["closeAt", "proposalDeadline", "hardDeadline"]) {
    assert.ok(problems({ [field]: future }).length > 0, `${field} in the future`);
  }
  assert.ok(problems({ sourceAllowlist: ["https://sec.gov/x"] }).length > 0, "a real source");
  assert.ok(problems({ sourceAllowlist: ["https://example.com.evil.test/x"] }).length > 0, "lookalike host");
  assert.ok(problems({ sourceAllowlist: [] }).length > 0, "no sources");
  assert.ok(problems({ entityId: "acme-corp" }).length > 0, "a company that could exist");
});

// --- The auto-loaded agent instructions stay small ------------------------------------------

const agentInstructionBudgetBytes = 4000;

test("the auto-loaded agent instructions stay within their budget", () => {
  assert.equal(
    readText("CLAUDE.md").trim(),
    "@AGENTS.md",
    "CLAUDE.md only imports AGENTS.md: put instructions in AGENTS.md, or better in docs/.",
  );
  const size = Buffer.byteLength(readText("AGENTS.md"), "utf8");
  assert.ok(
    size <= agentInstructionBudgetBytes,
    `AGENTS.md is ${size} bytes, over its ${agentInstructionBudgetBytes}-byte budget. Every session loads it: ` +
      "move process or reference text to docs/ (for example docs/AGENT_PROCESS.md) and link it; do not raise the budget.",
  );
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
