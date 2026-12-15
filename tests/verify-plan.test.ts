import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  areas,
  changedPaths,
  planFor,
  readDocsOnlyPattern,
} from "../scripts/verify-plan-areas.mjs";

// scripts/verify-plan.mjs turns changed paths into the verification commands. The table lives in
// scripts/verify-plan-areas.mjs; these tests pin its mapping and keep it in step with ci.yml.

const ciText = readFileSync(".github/workflows/ci.yml", "utf8");
const docsOnly = readDocsOnlyPattern(ciText);

const commandsFor = (paths: string[]): string[] =>
  planFor(paths, docsOnly).steps.map((step) => step.command);

const conventionsCommand = "node --import tsx --test tests/repo-conventions.test.ts";

test("every change runs pnpm check first, then the conventions lints", () => {
  assert.equal(commandsFor(["tests/brier.test.ts"])[0], "pnpm check");
  assert.deepEqual(commandsFor(["tests/brier.test.ts"]), ["pnpm check", conventionsCommand]);
});

test("web paths map to the web commands", () => {
  const commands = commandsFor(["apps/web/app/page.tsx"]);
  assert.deepEqual(commands, [
    "pnpm check",
    conventionsCommand,
    "pnpm build",
    "pnpm test:browsers",
    "pnpm build:pages && node scripts/check-pages-export.mjs",
  ]);
});

test("service paths map to the service build commands", () => {
  const commands = commandsFor(["apps/api/src/server.ts"]);
  assert.ok(commands.includes("pnpm build:services"));
  assert.ok(commands.includes("pnpm test:service-build"));
  assert.ok(!commands.includes("pnpm test:browsers"));
});

test("the mechanism model and the Q13 harness map to the invariants run", () => {
  for (const path of ["packages/mechanism-model/src/index.ts", "scripts/q13/run-all.ts"]) {
    assert.ok(
      commandsFor([path]).includes("pnpm q13:invariants -- --scenarios 10000 --seed 1"),
      path,
    );
  }
});

test("contract and chain paths map to the contract suites", () => {
  for (const path of [
    "contracts/src/Market.sol",
    "packages/client/src/chain-guard.ts",
    "examples/agents/src/main.ts",
    "tests/anvil/rfq-relay.test.ts",
  ]) {
    const commands = commandsFor([path]);
    for (const command of ["pnpm test:contracts", "pnpm test:anvil", "pnpm test:contracts:seeds"]) {
      assert.ok(commands.includes(command), `${path} -> ${command}`);
    }
  }
});

test("a migration maps to the PostgreSQL suites and the local alpha", () => {
  const commands = commandsFor(["packages/adapters/migrations/0036_canonical_score_outcomes.sql"]);
  assert.ok(commands.includes("pnpm test:postgres"));
  assert.ok(commands.includes("pnpm drill:restore:test"));
  assert.ok(commands.includes("pnpm alpha:local"));
});

test("the autonomous drill and the images row are listed but marked as having no per-push job", () => {
  const autonomous = planFor(["tests/alpha/autonomous.test.ts"], docsOnly).steps.find((step) =>
    step.command.includes("tests/alpha/autonomous.test.ts"),
  );
  assert.ok(autonomous, "autonomous drill is planned");
  assert.match(autonomous.note, /nightly/);
  const images = planFor(["infra/Dockerfile.api"], docsOnly).steps.map((step) => step.command);
  assert.ok(images.includes("pnpm test:images"));
  assert.ok(images.includes("pnpm images:smoke"));
});

test("commands are deduplicated and keep table order", () => {
  const commands = commandsFor([
    "apps/web/app/page.tsx",
    "apps/api/src/server.ts",
    "packages/schemas/src/index.ts",
  ]);
  assert.equal(new Set(commands).size, commands.length);
  assert.equal(commands[0], "pnpm check");
  assert.ok(commands.indexOf("pnpm build") < commands.indexOf("pnpm build:services"));
});

test("a change that touches only docs-only paths may skip pnpm check but still runs the lints", () => {
  const plan = planFor(["docs/ROADMAP.md", "AGENTS.md", "docs/superpowers/plans/x.md"], docsOnly);
  assert.equal(plan.skipCheck, true);
  assert.deepEqual(
    plan.steps.map((step) => step.command),
    [conventionsCommand],
  );
  const mixed = planFor(["docs/ROADMAP.md", "README.md"], docsOnly);
  assert.equal(mixed.skipCheck, false);
  assert.equal(mixed.steps[0]?.command, "pnpm check");
});

test("the docs-only pattern is the one the changes job uses", () => {
  assert.ok(docsOnly.test("docs/ROADMAP.md"));
  assert.ok(docsOnly.test("docs/Q13_SIMULATION_PROGRESS.md"));
  assert.ok(!docsOnly.test("docs/DEVELOPMENT.md"));
  assert.ok(!docsOnly.test("a/AGENTS.md"));
});

test("a change to the workflows or the root manifests runs every per-push area", () => {
  for (const path of [".github/workflows/ci.yml", "package.json", "pnpm-lock.yaml"]) {
    const commands = commandsFor([path]);
    assert.ok(commands.includes("pnpm test:browsers"), path);
    assert.ok(commands.includes("pnpm test:postgres"), path);
    assert.ok(!commands.includes("pnpm test:images"), path);
  }
});

// Routing follows what the suites import, over-approximating: a path missing here sends a
// contributor past a suite that would have caught the change.
function assertRoutes(paths: string[], commands: string[]): void {
  for (const path of paths) {
    const planned = commandsFor([path]);
    for (const command of commands) {
      assert.ok(planned.includes(command), `${path} should run ${command}`);
    }
  }
}

test("code that the PostgreSQL suites import maps to them", () => {
  assertRoutes(
    [
      "packages/application/src/identity.ts",
      "packages/application/src/forecasts.ts",
      "packages/application/src/content.ts",
      "packages/application/src/suggestions.ts",
      "packages/application/src/chain-indexer.ts",
      "packages/application/src/health.ts",
      "packages/application/src/operator-status.ts",
      "packages/domain/src/protocol-reducer.ts",
      "packages/ports/src/index.ts",
      "apps/api/src/database-errors.ts",
      "apps/api/src/server.ts",
      "apps/indexer/src/main.ts",
      "tests/helpers/postgres.ts",
      "scripts/check-contracts.mjs",
    ],
    ["pnpm test:postgres", "pnpm drill:restore:test"],
  );
});

test("code that the local alpha imports maps to it", () => {
  assertRoutes(
    [
      "packages/domain/src/protocol-reducer.ts",
      "packages/domain/src/forecast-merkle.ts",
      "packages/schemas/src/index.ts",
      "packages/client/src/index.ts",
      "packages/ports/src/index.ts",
      "tests/helpers/postgres.ts",
      "scripts/check-contracts.mjs",
    ],
    ["pnpm alpha:local"],
  );
});

test("code that the Anvil suites import maps to the contract suites", () => {
  assertRoutes(
    [
      "packages/domain/src/protocol-reducer.ts",
      "packages/application/src/identity.ts",
      "packages/application/src/chain-indexer.ts",
      "packages/adapters/src/identity-crypto.ts",
      "packages/adapters/src/identity-store.ts",
      "packages/adapters/src/rpc-probe.ts",
      "packages/schemas/src/index.ts",
      "packages/ports/src/index.ts",
      "apps/api/src/server.ts",
      "tests/helpers/postgres.ts",
    ],
    ["pnpm test:contracts", "pnpm test:anvil", "pnpm test:contracts:seeds"],
  );
});

test("a published deployment manifest maps to the web commands, its template does not", () => {
  assertRoutes(
    ["deployments/base-sepolia/alpha-2.manifest.json", "deployments/base-sepolia/p2-alpha-1.manifest.json"],
    ["pnpm build", "pnpm test:browsers", "pnpm build:pages && node scripts/check-pages-export.mjs"],
  );
  assert.ok(!commandsFor(["deployments/base-sepolia/env.example"]).includes("pnpm test:browsers"));
  assert.ok(!commandsFor(["deployments/base-sepolia/manifest.template.json"]).includes("pnpm test:browsers"));
});

test("a schema change maps to the PostgreSQL suites", () => {
  assertRoutes(
    ["packages/schemas/src/protocol-params.ts"],
    ["pnpm test:postgres", "pnpm drill:restore:test"],
  );
});

test("a Solidity source change maps to the local alpha, which deploys the compiled contracts", () => {
  assertRoutes(
    ["contracts/src/protocol/BlinkMarkets.sol", "contracts/src/Market.sol"],
    ["pnpm alpha:local", "pnpm test:contracts"],
  );
  assert.ok(!commandsFor(["contracts/test/Market.t.sol"]).includes("pnpm alpha:local"));
});

test("the runner pins and ignore files route to the jobs they affect", () => {
  assertRoutes([".dockerignore"], ["pnpm test:images", "pnpm images:smoke"]);
  assertRoutes(
    [".nvmrc", ".npmrc"],
    ["pnpm test:browsers", "pnpm test:postgres", "pnpm test:anvil", "pnpm alpha:local"],
  );
  assertRoutes(
    [".github/workflows/autonomous.yml"],
    ["node --import tsx --test tests/alpha/autonomous.test.ts"],
  );
});

// The web area follows the dependency graph: each @blink package the web depends on must route to
// the web commands, so a new dependency cannot go unverified.
test("the web area routes every @blink package that the web depends on", () => {
  const manifest = JSON.parse(readFileSync("apps/web/package.json", "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).filter(
    (name) => name.startsWith("@blink/"),
  );
  assert.ok(dependencies.length > 0, "the web depends on at least @blink/schemas");
  for (const name of dependencies) {
    const directory = readdirSync("packages").find((entry) => {
      const file = `packages/${entry}/package.json`;
      return existsSync(file) && (JSON.parse(readFileSync(file, "utf8")) as { name?: string }).name === name;
    });
    assert.ok(directory, `${name} has no directory under packages/`);
    assertRoutes([`packages/${directory}/src/index.ts`], ["pnpm build", "pnpm test:browsers"]);
  }
});

// A throwaway repository with one commit on main, for the git side of changedPaths.
function inTempRepo(body: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "verify-plan-"));
  try {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "plan test",
      GIT_AUTHOR_EMAIL: "plan-test@example.invalid",
      GIT_COMMITTER_NAME: "plan test",
      GIT_COMMITTER_EMAIL: "plan-test@example.invalid",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const writeIn = (dir: string, path: string): void => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), "x\n");
};

test("changedPaths returns non-ASCII names as they are, not as C-quoted strings", () => {
  inTempRepo((dir) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    writeIn(dir, "apps/web/app/\u4e2d\u6587-untracked.tsx");
    writeIn(dir, "apps/web/app/\u4e2d\u6587-staged.tsx");
    git("add", "apps/web/app/\u4e2d\u6587-staged.tsx");
    writeIn(dir, "apps/web/app/plain.tsx");
    const paths = changedPaths(undefined, dir);
    assert.deepEqual(paths, [
      "apps/web/app/plain.tsx",
      "apps/web/app/\u4e2d\u6587-staged.tsx",
      "apps/web/app/\u4e2d\u6587-untracked.tsx",
    ]);
    assert.ok(commandsFor(paths).includes("pnpm test:browsers"));
  });
});

test("changedPaths reads committed non-ASCII names against the base", () => {
  inTempRepo((dir) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: process.env });
    git("checkout", "-q", "-b", "topic");
    writeIn(dir, "docs/\u4e2d\u6587.md");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "change");
    assert.deepEqual(changedPaths("main", dir), ["docs/\u4e2d\u6587.md"]);
  });
});

function run(...args: string[]): string {
  return execFileSync("node", ["scripts/verify-plan.mjs", ...args], { encoding: "utf8" });
}

test("the command prints each command with its area, and the skip reason for docs-only changes", () => {
  const out = run("--files", "apps/web/app/page.tsx", "docs/ROADMAP.md");
  assert.match(out, /pnpm check/);
  assert.match(out, /pnpm test:browsers/);
  const skip = run("--files", "docs/ROADMAP.md");
  assert.match(skip, /pnpm check.*may be skipped/s);
  assert.match(skip, /ci\.yml/);
  assert.match(skip, /node --import tsx --test tests\/repo-conventions\.test\.ts/);
  assert.doesNotMatch(skip, /pnpm test:/);
});

test("the command works from any directory inside the repository", () => {
  const out = execFileSync(
    "node",
    [join(resolve("."), "scripts", "verify-plan.mjs"), "--files", "apps/web/app/page.tsx"],
    { cwd: join(resolve("."), "scripts"), encoding: "utf8" },
  );
  assert.match(out, /pnpm test:browsers/);
});

// The table must list what CI runs: a command added to a CI job but not to the table (or the
// reverse) would send a contributor to the wrong verification.
test("the table's commands equal the run commands of the CI jobs", () => {
  type Step = { id?: string; run?: string };
  type Workflow = { jobs: Record<string, { steps?: Step[] }> };
  const workflow = parse(ciText) as Workflow;
  const ciCommands = new Set<string>();
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === "changes" || name === "ci-ok") continue;
    for (const step of job.steps ?? []) {
      const command = step.run?.trim();
      if (command === undefined) continue;
      // Browser installation and the OS-release lookup prepare the runner; they verify nothing.
      if (command.startsWith("pnpm exec playwright install") || step.id === "os") continue;
      ciCommands.add(command);
    }
  }
  // `pnpm check` runs these itself, and CI repeats some of them as a prerequisite of a job.
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: Record<string, string>;
  };
  const insideCheck = new Set(packageJson.scripts.check!.split(" && "));
  const tableCommands = new Set(
    areas.filter((area) => area.perPush).flatMap((area) => area.commands),
  );
  for (const command of ciCommands) {
    if (insideCheck.has(command)) continue;
    assert.ok(tableCommands.has(command), `CI runs "${command}" but the table in scripts/verify-plan-areas.mjs does not list it`);
  }
  for (const command of tableCommands) {
    assert.ok(ciCommands.has(command), `the table lists "${command}" but no CI job runs it`);
  }
});

test("the rows without a per-push job are exactly the images and autonomous rows", () => {
  const without = areas.filter((area) => !area.perPush).map((area) => area.id).sort();
  assert.deepEqual(without, ["autonomous", "images"]);
});

test("an unreadable base ref prints one message and exits 2, with no stack trace", () => {
  const result = spawnSync("node", ["scripts/verify-plan.mjs", "--base", "no-such-ref-for-verify-plan"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 2, result.stderr);
  const lines = result.stderr.trim().split("\n");
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0]!, /^The changed paths could not be read against no-such-ref-for-verify-plan: .*no-such-ref-for-verify-plan.*Pass --base <ref>/);
  assert.equal(result.stdout, "");
});
