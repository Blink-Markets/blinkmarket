import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { ciPlan, outputNames } from "../scripts/ci-plan.mjs";
import { readDocsOnlyPattern } from "../scripts/verify-plan-areas.mjs";

// scripts/ci-plan.mjs decides what the pull request workflow runs. These tests pin the decision for
// real path lists and every fail-safe rule: whatever is uncertain runs everything in full.

const ignored = readDocsOnlyPattern(readFileSync(".github/workflows/ci.yml", "utf8")).source;

const outputsFor = (paths: string[] | null, eventName = "pull_request"): Record<string, string> =>
  ciPlan({ eventName, paths, ignored }).outputs;

const everything = {
  check: "true",
  "check-mode": "full",
  web: "true",
  services: "true",
  q13: "true",
  solidity: "true",
  contracts: "true",
  postgres: "true",
  "alpha-local": "true",
  "web-live": "true",
};

/** A selected pull request run: the `check` job plus the named areas. */
const selected = (...areas: (keyof typeof everything)[]): Record<string, string> => ({
  ...Object.fromEntries(Object.keys(everything).map((name) => [name, "false"])),
  check: "true",
  "check-mode": "selected",
  ...Object.fromEntries(areas.map((name) => [name, "true"])),
});

const nothing = { ...selected(), check: "false" };

test("the plan has one output per job area, and the mode of the check job", () => {
  assert.deepEqual([...outputNames].sort(), Object.keys(everything).sort());
});

// Path lists of merged pull requests, by the commit that merged them.
const samples: [name: string, paths: string[], expected: Record<string, string>][] = [
  [
    "documentation only (f5fe30d)",
    [
      "docs/ROADMAP.md",
      "docs/superpowers/plans/2026-12-22-next-generation-stage-2b-early-exit.md",
      "docs/superpowers/specs/2026-11-23-next-generation-design.md",
    ],
    nothing,
  ],
  [
    "only the check job (a3b8f4c)",
    ["docs/FLEET_TESTNET_RUN_DELIVERY.md", "docs/superpowers/plans/2026-12-10-fleet-testnet-run.md"],
    selected(),
  ],
  [
    "web only (f3a93a2)",
    ["apps/web/app/team/page.tsx", "apps/web/components/SiteFooter.tsx", "tests/browser/footer.spec.ts"],
    selected("web", "web-live"),
  ],
  [
    "contracts only (ba4b31e)",
    [
      "contracts/README.md",
      "contracts/src/protocol/MockYieldVault.sol",
      "contracts/test/protocol/MockUSDC.sol",
      "contracts/test/protocol/MockYieldVault.t.sol",
      "docs/NEXT_GENERATION_PROGRESS.md",
    ],
    // alpha-local and web-live deploy what contracts/src compiles.
    selected("solidity", "contracts", "alpha-local", "web-live"),
  ],
  [
    "mechanism model only (0b38b62)",
    [
      "docs/OPERATIONS.md",
      "docs/P1_PROTOCOL_CONTRACTS.md",
      "docs/superpowers/specs/2026-11-23-next-generation-design.md",
      "packages/mechanism-model/src/resolution.ts",
      "tests/mechanism-model-resolution.test.ts",
    ],
    // The Anvil suites compare the contracts with the model.
    selected("q13", "contracts"),
  ],
  [
    "service packages (3d225cb)",
    [
      "docs/D1_EVENT_DRIVEN_PROGRESS.md",
      "packages/adapters/src/forecast-store.ts",
      "packages/application/src/freshness.ts",
      "packages/ports/src/forecasts.ts",
      "tests/market-freshness.test.ts",
      "tests/postgres/forecast-freshness.test.ts",
    ],
    selected("services", "contracts", "postgres", "alpha-local", "web-live"),
  ],
  [
    "a manifest change (06890f4)",
    ["docs/DEVELOPMENT.md", "package.json", "scripts/check-changed.mjs", "tests/check-changed.test.ts"],
    everything,
  ],
  [
    "a workflow change (b8a764a)",
    [".github/workflows/ci.yml", "AGENTS.md", "docs/DEVELOPMENT.md", "tests/ci-workflow.test.ts"],
    everything,
  ],
];

for (const [name, paths, expected] of samples) {
  test(`plan: ${name}`, () => {
    assert.deepEqual(outputsFor(paths), expected);
  });
}

test("any event that is not a pull request runs everything in full", () => {
  for (const eventName of ["push", "workflow_dispatch", "merge_group", "schedule", ""]) {
    assert.deepEqual(outputsFor(["docs/ROADMAP.md"], eventName), everything, eventName);
    assert.deepEqual(outputsFor(null, eventName), everything, eventName);
  }
});

test("an unreadable or empty diff runs everything in full, never nothing", () => {
  assert.deepEqual(outputsFor(null), everything);
  assert.deepEqual(outputsFor([]), everything);
});

test("an error in the plan runs everything in full", () => {
  for (const pattern of [undefined, "", "("]) {
    const plan = ciPlan({ eventName: "pull_request", paths: ["docs/ROADMAP.md"], ignored: pattern });
    assert.deepEqual(plan.outputs, everything, String(pattern));
    assert.equal(plan.failed, true, String(pattern));
  }
});

test("a change to the workflow, the pins, the manifests or the plan itself runs everything in full", () => {
  for (const path of [
    ".github/workflows/ci.yml",
    ".github/workflows/pages.yml",
    ".github/workflows/autonomous.yml",
    ".github/actions/setup/action.yml",
    "package.json",
    "apps/web/package.json",
    "packages/domain/package.json",
    "video/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "tsconfig.base.json",
    ".nvmrc",
    ".npmrc",
    ".gitattributes",
    "scripts/ci-plan.mjs",
    "scripts/ci-plan.d.mts",
    "scripts/verify-plan.mjs",
    "scripts/verify-plan-areas.mjs",
    "scripts/check-changed.mjs",
    "scripts/check-changed-select.mjs",
  ]) {
    assert.deepEqual(outputsFor([path, "docs/OPERATIONS.md"]), everything, path);
  }
});

// No row knows the lint rules or the check scripts that pnpm test runs, so a pull request that
// changes one is judged by the full pnpm check. A row that routed one has to say so here.
test("a change to the lint rules or to a check that pnpm check runs, runs everything in full", () => {
  for (const path of [
    "eslint.config.mjs",
    "scripts/check-lint.ts",
    "scripts/check-eslint-rules.mjs",
    "scripts/check-eslint-rules.d.mts",
    "scripts/check-test-hygiene.ts",
    "scripts/check-doc-paths.ts",
    "scripts/check-english.ts",
    "scripts/check-observe.ts",
    "scripts/check-pr-description.ts",
    "scripts/check-workflows.ts",
  ]) {
    assert.ok(existsSync(path), `${path} no longer exists`);
    assert.deepEqual(outputsFor([path, "docs/OPERATIONS.md"]), everything, path);
  }
});

test("a path the table does not know runs everything in full", () => {
  for (const path of [
    "packages/notifications/src/index.ts",
    "apps/admin/src/main.ts",
    "services/new/main.go",
    "scripts/new-tool.ts",
    "tests/fuzz/new.test.ts",
    "Makefile",
    ".env.example",
    ".gitignore",
  ]) {
    assert.deepEqual(outputsFor([path]), everything, path);
  }
});

test("the paths only the check job needs stay selected", () => {
  for (const path of [
    "docs/OPERATIONS.md",
    "docs/adr/0003-x.md",
    "docs/pitch/a.html",
    "tests/brier.test.ts",
    "tests/showcase-claims.ts",
    "video/src/time.ts",
    "fixtures/replay/market-spec.json",
    "README.md",
    "README.zh-TW.md",
    "REVIEW.md",
    "LICENSE",
    ".coderabbit.yaml",
    ".claude/skills/verify/SKILL.md",
    ".github/ISSUE_TEMPLATE/bug.yml",
    "scripts/check-boundaries.mjs",
    "scripts/review-checks.mjs",
    "scripts/reliability-checks.mjs",
    "scripts/ops-status.ts",
    "infra/compose.yaml",
  ]) {
    assert.deepEqual(outputsFor([path]), selected(), path);
  }
});

test("a path on the documentation-only list next to code does not skip the code's jobs", () => {
  assert.deepEqual(outputsFor(["docs/ROADMAP.md", "apps/web/app/page.tsx"]), selected("web", "web-live"));
});

// The script itself, run the way the `changes` job runs it: node only, against a real repository.

const script = resolve("scripts/ci-plan.mjs");

/** What a full-history checkout calls the default branch. */
const publishMain = (git: (...args: string[]) => string) => git("update-ref", "refs/remotes/origin/main", "main");

/** The step's env for a pull request whose head is `head`. */
const pullRequest = (head: string) => ({ EVENT_NAME: "pull_request", DEFAULT_BRANCH: "main", HEAD_SHA: head });

function inTempRepo(body: (dir: string, git: (...args: string[]) => string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ci-plan-"));
  try {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "plan test",
      GIT_AUTHOR_EMAIL: "plan-test@example.invalid",
      GIT_COMMITTER_NAME: "plan test",
      GIT_COMMITTER_EMAIL: "plan-test@example.invalid",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    publishMain(git);
    body(dir, git);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function commit(dir: string, git: (...args: string[]) => string, paths: string[]): string {
  for (const path of paths) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), "x\n");
  }
  git("add", "-A");
  git("commit", "-q", "-m", "change");
  return git("rev-parse", "HEAD");
}

function runScript(dir: string, env: Record<string, string>) {
  const output = join(dir, ".gh-output");
  writeFileSync(output, "");
  const result = spawnSync("node", [script], {
    cwd: dir,
    env: { PATH: process.env.PATH!, GITHUB_OUTPUT: output, IGNORED: ignored, ...env },
    encoding: "utf8",
  });
  const lines = readFileSync(output, "utf8").split("\n").filter(Boolean);
  return {
    status: result.status,
    stdout: result.stdout,
    lines,
    outputs: Object.fromEntries(lines.map((line) => line.split("=") as [string, string])),
  };
}

test("the script reads the three-dot diff and writes every output once", () => {
  inTempRepo((dir, git) => {
    git("checkout", "-q", "-b", "topic");
    const head = commit(dir, git, ["apps/web/app/\u4e2d.tsx"]);
    const check = () => {
      const run = runScript(dir, pullRequest(head));
      assert.equal(run.status, 0, run.stdout);
      assert.deepEqual(run.outputs, selected("web", "web-live"), run.stdout);
      assert.equal(run.lines.length, outputNames.length);
      assert.match(run.stdout, /apps\/web\/app\/\u4e2d\.tsx/, "the log lists the changed paths");
    };
    check();
    // Main moves on after the topic branched: those files are not the pull request's.
    git("checkout", "-q", "main");
    commit(dir, git, ["contracts/src/OnMain.sol"]);
    publishMain(git);
    check();
  });
});

test("a stacked pull request gets the jobs its whole stack needs, not those of its own delta", () => {
  inTempRepo((dir, git) => {
    git("checkout", "-q", "-b", "parent");
    const parent = commit(dir, git, ["contracts/src/A.sol", "packages/client/src/index.ts"]);
    git("checkout", "-q", "-b", "child");
    const head = commit(dir, git, ["apps/web/app/page.tsx"]);
    // The event of a stacked pull request names the parent as its base; the plan does not read it.
    const run = runScript(dir, { ...pullRequest(head), BASE_SHA: parent });
    assert.deepEqual(run.outputs, selected("web", "services", "solidity", "contracts", "alpha-local", "web-live"), run.stdout);
  });
});

test("the script counts both sides of a rename", () => {
  inTempRepo((dir, git) => {
    commit(dir, git, ["contracts/src/A.sol"]);
    publishMain(git);
    git("checkout", "-q", "-b", "topic");
    mkdirSync(join(dir, "docs"), { recursive: true });
    git("mv", "contracts/src/A.sol", "docs/ROADMAP.md");
    git("commit", "-q", "-m", "move");
    const run = runScript(dir, pullRequest(git("rev-parse", "HEAD")));
    assert.deepEqual(run.outputs, selected("solidity", "contracts", "alpha-local", "web-live"), run.stdout);
  });
});

test("the script runs everything when the diff cannot be read or is empty, and says why", () => {
  inTempRepo((dir, git) => {
    const main = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "topic");
    const head = commit(dir, git, ["apps/web/app/page.tsx"]);
    // A local branch is not what the checkout calls the default branch.
    git("branch", "local-only", "main");
    const cases: Record<string, Record<string, string>> = {
      "a default branch that does not exist": { ...pullRequest(head), DEFAULT_BRANCH: "no-such-branch" },
      "a default branch that is only local": { ...pullRequest(head), DEFAULT_BRANCH: "local-only" },
      "no default branch": { EVENT_NAME: "pull_request", HEAD_SHA: head },
      "no head": { EVENT_NAME: "pull_request", DEFAULT_BRANCH: "main" },
      "an unknown head": pullRequest("0".repeat(40)),
      "an empty diff": pullRequest(main),
      "no docs-only pattern": { ...pullRequest(head), IGNORED: "" },
      "no event": {},
    };
    for (const [label, env] of Object.entries(cases)) {
      const run = runScript(dir, env);
      assert.equal(run.status, 0, `${label}: ${run.stdout}`);
      assert.deepEqual(run.outputs, everything, label);
      assert.match(run.stdout, /Everything runs in full: /, label);
    }
  });
});

// An unknown path is named in the reason for the full run, and a file name may hold a newline.
test("no line of the log is a workflow command that a file name wrote", () => {
  inTempRepo((dir, git) => {
    git("checkout", "-q", "-b", "topic");
    const head = commit(dir, git, ["x\n::error::spoof"]);
    const run = runScript(dir, pullRequest(head));
    assert.deepEqual(run.outputs, everything, run.stdout);
    const commands = run.stdout.split(/[\r\n]+/).filter((line) => line.trimStart().startsWith("::"));
    assert.deepEqual(commands, [], run.stdout);
    assert.match(run.stdout, /^Everything runs in full: the table does not know x\\n::error::spoof\.$/m);
  });
});

test("the script needs no install: it imports only Node and its own neighbours", () => {
  const seen = new Set<string>();
  const queue = [script];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(/^(?:import|export)\b[^"']*?from\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/gm)) {
      const specifier = (match[1] ?? match[2])!;
      if (specifier.startsWith("node:")) continue;
      assert.ok(specifier.startsWith("./"), `${file} imports ${specifier}, which needs an install`);
      queue.push(join(dirname(file), specifier));
    }
  }
  assert.ok(seen.size >= 2, "it reads the table from scripts/verify-plan-areas.mjs");
});
