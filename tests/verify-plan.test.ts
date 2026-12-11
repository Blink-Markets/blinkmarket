import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  areas,
  planFor,
  readDocsOnlyPattern,
} from "../scripts/verify-plan-areas.mjs";

// scripts/verify-plan.mjs turns changed paths into the verification commands. The table lives in
// scripts/verify-plan-areas.mjs; these tests pin its mapping and keep it in step with ci.yml.

const ciText = readFileSync(".github/workflows/ci.yml", "utf8");
const docsOnly = readDocsOnlyPattern(ciText);

const commandsFor = (paths: string[]): string[] =>
  planFor(paths, docsOnly).steps.map((step) => step.command);

test("every change runs pnpm check first", () => {
  assert.equal(commandsFor(["tests/brier.test.ts"])[0], "pnpm check");
  assert.deepEqual(commandsFor(["tests/brier.test.ts"]), ["pnpm check"]);
});

test("web paths map to the web commands", () => {
  const commands = commandsFor(["apps/web/app/page.tsx"]);
  assert.deepEqual(commands, [
    "pnpm check",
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

test("a change that touches only docs-only paths may skip pnpm check", () => {
  const plan = planFor(["docs/ROADMAP.md", "AGENTS.md", "docs/superpowers/plans/x.md"], docsOnly);
  assert.equal(plan.skipCheck, true);
  assert.deepEqual(plan.steps, []);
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
  assert.doesNotMatch(skip, /pnpm test:/);
});

// The table must list what CI runs: a command added to a CI job but not to the table (or the
// reverse) would send a contributor to the wrong verification.
test("the table's commands equal the run commands of the CI jobs", () => {
  type Step = { run?: string };
  type Workflow = { jobs: Record<string, { steps?: Step[] }> };
  const workflow = parse(ciText) as Workflow;
  const ciCommands = new Set<string>();
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === "changes" || name === "ci-ok") continue;
    for (const step of job.steps ?? []) {
      const command = step.run?.trim();
      if (command === undefined) continue;
      // Browser installation and the OS-release lookup prepare the runner; they verify nothing.
      if (command.startsWith("pnpm exec playwright install") || command.startsWith("echo ")) continue;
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
