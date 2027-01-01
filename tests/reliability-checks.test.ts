import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deadOwnerPatterns } from "../scripts/check-doc-paths.ts";
import { changedLines, checks, matchingChecks } from "../scripts/reliability-checks.mjs";

// The reliability checklist (docs/VERIFICATION.md, "Reliability checks"): each item has a trigger
// read from the diff, a check for the reviewer, and the pull requests or issues behind it.

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "scripts", "review-checks.mjs");

function ids(changes: { path: string; lines?: string[] }[]): string[] {
  return matchingChecks(changes.map((change) => ({ lines: [], ...change }))).map((match) => match.check.id);
}

test("every item has an id, a trigger, a check and at least one traceable source", () => {
  const seen = new Set<string>();
  for (const check of checks) {
    assert.match(check.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, check.id);
    assert.ok(!seen.has(check.id), `duplicate id ${check.id}`);
    seen.add(check.id);
    assert.ok(check.title.length > 0 && check.check.length > 0, check.id);
    assert.ok(check.paths.length > 0, `${check.id}: no path trigger`);
    assert.ok(check.sources.length > 0, `${check.id}: an item without a source is an opinion, not a lesson`);
    for (const source of check.sources) {
      assert.match(source.ref, /^#\d+$/, `${check.id}: a source is a pull request or issue number`);
      assert.ok(source.note.length > 0, `${check.id} ${source.ref}: say what went wrong there`);
    }
  }
});

test("an item without a line pattern matches on the path alone", () => {
  assert.ok(ids([{ path: "examples/agents/src/roles/trader.ts" }]).includes("agent-loop-cannot-wedge"));
  assert.ok(ids([{ path: "contracts/src/protocol/BlinkJurors.sol" }]).includes("contract-change-mirrored-offchain"));
});

test("an item with a line pattern needs a matching added or removed line in a triggering file", () => {
  const path = "contracts/src/protocol/BlinkResolution.sol";
  assert.ok(!ids([{ path, lines: ["uint256 x = 1;"] }]).includes("contract-deadline-reachable"));
  assert.ok(
    ids([{ path, lines: ["if (block.timestamp > appealEnd) revert TooLate();"] }]).includes("contract-deadline-reachable"),
  );
  // The matching line must be in a file the item's paths name, not anywhere in the change.
  assert.ok(
    !ids([
      { path, lines: ["uint256 x = 1;"] },
      { path: "docs/ROADMAP.md", lines: ["block.timestamp"] },
    ]).includes("contract-deadline-reachable"),
  );
});

test("a match says which paths and which changed line triggered it", () => {
  const [match] = matchingChecks([
    { path: "examples/agents/src/lib/send.ts", lines: ["const hash = await wallet.writeContract(request);"] },
  ]).filter((found) => found.check.id === "tx-send-once");
  assert.ok(match !== undefined);
  assert.deepEqual(match.paths, ["examples/agents/src/lib/send.ts"]);
  assert.equal(match.line, "const hash = await wallet.writeContract(request);");
});

test("a change to documentation and planning notes matches no item", () => {
  assert.deepEqual(ids([{ path: "docs/ROADMAP.md", lines: ["deadline fee reward"] }, { path: "README.md" }]), []);
});

test("a change to the checks themselves asks for proof that the check still fails", () => {
  for (const path of [".github/workflows/ci.yml", "scripts/check-changed.mjs", "tests/repo-conventions.test.ts", "REVIEW.md"]) {
    assert.ok(ids([{ path }]).includes("check-still-fails"), path);
  }
});

test("changedLines reads the added and the removed lines of a unified diff per file, without the markers", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,0 +2,2 @@",
    "+const one = 1;",
    "+++counter;",
    "-const gone = 0;",
    "---counter;",
    "diff --git a/dir/b c.ts b/dir/b c.ts",
    "--- /dev/null",
    "+++ b/dir/b c.ts",
    "@@ -0,0 +1 @@",
    "+export {};",
    "diff --git a/old.ts b/old.ts",
    "--- a/old.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-await wallet.sendTransaction(tx);",
  ].join("\n");
  assert.deepEqual(changedLines(diff), new Map([
    ["a.ts", ["const one = 1;", "++counter;", "const gone = 0;", "--counter;"]],
    ["dir/b c.ts", ["export {};"]],
    ["old.ts", ["await wallet.sendTransaction(tx);"]],
  ]));
});

test("removing a guard triggers the item, not only adding one", () => {
  const diff = [
    "diff --git a/contracts/src/protocol/BlinkResolution.sol b/contracts/src/protocol/BlinkResolution.sol",
    "--- a/contracts/src/protocol/BlinkResolution.sol",
    "+++ b/contracts/src/protocol/BlinkResolution.sol",
    "@@ -10 +9,0 @@",
    "-        if (block.timestamp > appealEnd) revert TooLate();",
  ].join("\n");
  const changes = [...changedLines(diff)].map(([path, lines]) => ({ path, lines }));
  assert.ok(matchingChecks(changes).some((match) => match.check.id === "contract-deadline-reachable"));
});

test("the paths of the checks trigger check-still-fails, and the verify skill does not", () => {
  for (const path of [
    "AGENTS.md",
    "CLAUDE.md",
    "CONTRIBUTING.md",
    "docs/VERIFICATION.md",
    "docs/AGENT_PROCESS.md",
    ".github/pull_request_template.md",
    ".claude/settings.json",
    "tests/browser/playwright.config.ts",
    "tests/alpha/web-live/playwright.config.ts",
    "tests/site-walk/playwright.config.ts",
    "eslint.config.mjs",
    "tests/eslint.test.ts",
    "tests/pr-description.test.ts",
    "tests/toolchain.test.ts",
    "tests/workflow-lint.test.ts",
    "scripts/ci-plan.mjs",
    "scripts/ci-plan.d.mts",
    "tests/ci-plan.test.ts",
    "tests/helpers/ci-workflow.ts",
  ]) {
    assert.ok(ids([{ path }]).includes("check-still-fails"), path);
  }
  assert.ok(!ids([{ path: ".claude/skills/verify/SKILL.md" }]).includes("check-still-fails"));
});

// The trigger of check-still-fails repeats the "Checks" block of CODEOWNERS, file by file.
test("a file is owned under Checks in CODEOWNERS exactly when its change triggers check-still-fails", () => {
  const lines = readFileSync(join(root, ".github/CODEOWNERS"), "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith("# Checks:"));
  assert.ok(start >= 0, "the Checks block of .github/CODEOWNERS starts with '# Checks:'");
  const end = lines.indexOf("", start);
  const rules = lines.flatMap((line, index) => {
    if (line.trim() === "" || line.startsWith("#")) return [];
    const [pattern, ...owners] = line.trim().split(/\s+/);
    return [{ pattern: pattern!, check: index > start && index < end && owners.length > 0 }];
  });
  rules.reverse();
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter((path) => path !== "");
  // The last line that matches a file decides, as GitHub reads the file.
  const owned = files.filter((file) => rules.find((rule) => deadOwnerPatterns(rule.pattern, [file]).length === 0)?.check);
  assert.ok(owned.length > 30, "the files of the Checks block were not found");
  assert.deepEqual(
    files.filter((file) => ids([{ path: file }]).includes("check-still-fails")),
    owned,
    "keep the Checks block of .github/CODEOWNERS and the check-still-fails paths of scripts/reliability-checks.mjs in step",
  );
});

test("the API input item covers every application module that takes caller input", () => {
  for (const name of ["content", "forecasts", "rfq-relay", "suggestions", "identity", "tx-tracking"]) {
    assert.ok(ids([{ path: `packages/application/src/${name}.ts` }]).includes("api-refuses-bad-input"), name);
  }
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "ignore" });
}

function write(cwd: string, path: string, text: string): void {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
}

test("the command lists the items a change triggers, from committed, unstaged and untracked edits", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-checks-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    write(dir, "examples/agents/src/lib/send.ts", "export const a = 1;\n");
    write(dir, "docs/ROADMAP.md", "x\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    git(dir, "checkout", "-q", "-b", "topic/x");
    write(dir, "docs/ROADMAP.md", "y\n");
    git(dir, "commit", "-q", "-am", "docs");

    const run = (...args: string[]) =>
      spawnSync(process.execPath, [script, "--base", "main", "--cwd", dir, ...args], { encoding: "utf8" });

    const none = run();
    assert.equal(none.status, 0, none.stderr);
    assert.match(none.stdout, /No reliability check is triggered/);

    // An unstaged edit and an untracked file both count.
    write(dir, "examples/agents/src/lib/send.ts", "export const a = 1;\nawait wallet.sendTransaction(tx);\n");
    write(dir, "apps/worker/src/new-job.ts", "export {};\n");
    const some = run();
    assert.equal(some.status, 0, some.stderr);
    assert.match(some.stdout, /tx-send-once/);
    assert.match(some.stdout, /agent-loop-cannot-wedge/);
    assert.match(some.stdout, /examples\/agents\/src\/lib\/send\.ts/);
    assert.match(some.stdout, /#116/);
    assert.doesNotMatch(some.stdout, /contract-deadline-reachable/);

    const all = run("--all");
    assert.equal(all.status, 0, all.stderr);
    for (const check of checks) assert.ok(all.stdout.includes(check.id), check.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unrelated edit to a tracked file is not read as if the whole file were new", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-checks-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    write(dir, "examples/agents/src/lib/send.ts", "await wallet.sendTransaction(tx);\nexport const a = 1;\n");
    write(dir, "examples/agents/src/lib/mode.ts", "await wallet.sendTransaction(tx);\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    // Settings of the person's git that change how a diff is printed must not change the result.
    git(dir, "config", "diff.mnemonicPrefix", "true");
    git(dir, "config", "color.diff", "always");
    write(dir, "examples/agents/src/lib/send.ts", "await wallet.sendTransaction(tx);\nexport const a = 2;\n");
    chmodSync(join(dir, "examples/agents/src/lib/mode.ts"), 0o755);
    const result = spawnSync(process.execPath, [script, "--base", "main", "--cwd", dir], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /agent-loop-cannot-wedge/);
    assert.doesNotMatch(result.stdout, /tx-send-once/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable base ref prints one message and exits 2", () => {
  const result = spawnSync(process.execPath, [script, "--base", "no-such-ref"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.equal(result.stderr.trim().split("\n").length, 1, result.stderr);
});
