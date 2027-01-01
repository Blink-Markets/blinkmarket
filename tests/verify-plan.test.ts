import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { ciPlan } from "../scripts/ci-plan.mjs";
import { loadRepo, reachable } from "../scripts/check-changed-select.mjs";
import {
  areas,
  changedPaths,
  planFor,
  readDocsOnlyPattern,
} from "../scripts/verify-plan-areas.mjs";
// @ts-expect-error Plain JS module without a declaration file, as in tests/site-inputs.test.ts.
import { isSiteChange } from "../scripts/site-inputs.mjs";
import { ciText, commandsRun, fullCheck, unitPartCommand, workflow } from "./helpers/ci-workflow.ts";

// scripts/verify-plan.mjs turns changed paths into the verification commands. The table lives in
// scripts/verify-plan-areas.mjs; these tests pin its mapping and keep it in step with ci.yml.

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
    "pnpm test:browsers:live",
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

const forge = ["pnpm test:contracts", "pnpm test:contracts:seeds"];

test("contract and chain paths map to the contract suites, and Solidity paths to forge too", () => {
  for (const path of [
    "contracts/src/Market.sol",
    "packages/client/src/chain-guard.ts",
    "examples/agents/src/main.ts",
    "tests/anvil/rfq-relay.test.ts",
  ]) {
    assert.ok(commandsFor([path]).includes("pnpm test:anvil"), path);
  }
  for (const path of ["contracts/src/Market.sol", "contracts/test/protocol/Jurors.t.sol", "contracts/foundry.toml", "scripts/foundry.mjs"]) {
    const commands = commandsFor([path]);
    for (const command of [...forge, "pnpm test:anvil"]) assert.ok(commands.includes(command), `${path} -> ${command}`);
  }
  // Forge sees only contracts/, so TypeScript changes leave it out.
  for (const path of ["packages/client/src/chain-guard.ts", "apps/api/src/server.ts", "deployments/base-sepolia/env.example"]) {
    for (const command of forge) assert.ok(!commandsFor([path]).includes(command), `${path} -> ${command}`);
  }
});

// An Anvil suite compares the deployed contracts with the mechanism model on scenarios drawn from
// the harness's generator, so a change to either can fail it. Forge sees neither.
test("the mechanism model and its scenario generator map to the Anvil suites too", () => {
  for (const path of ["packages/mechanism-model/src/index.ts", "packages/mechanism-model/src/resolution.ts", "scripts/q13/prng.ts"]) {
    const commands = commandsFor([path]);
    assert.ok(commands.includes("pnpm test:anvil"), path);
    for (const command of forge) assert.ok(!commands.includes(command), `${path} -> ${command}`);
  }
  assert.ok(!commandsFor(["scripts/q13/run-all.ts"]).includes("pnpm test:anvil"), "only the generator, not the harness");
});

// The Anvil suites deploy the compiled contracts, so whatever starts forge starts them too.
test("every path of the solidity row starts the forge job and the Anvil job", () => {
  const solidity = areas.find((area) => area.id === "solidity")!;
  const contracts = areas.find((area) => area.id === "contracts")!;
  assert.deepEqual([solidity.ciJob, contracts.ciJob], ["contracts", "anvil"]);
  const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n");
  for (const path of tracked.filter((path) => solidity.paths.some((pattern) => pattern.test(path)))) {
    assert.ok(contracts.paths.some((pattern) => pattern.test(path)), path);
  }
});

test("everything the site is built from starts the browser suite", () => {
  const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const inputs = tracked.filter((path) => isSiteChange([path]));
  assert.ok(inputs.length > 50, "the site inputs are found");
  for (const path of inputs) assert.ok(commandsFor([path]).includes("pnpm test:browsers"), path);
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

test("code that the Anvil suites import maps to them", () => {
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
    ["pnpm test:anvil"],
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

test("what the live website test builds, serves and deploys maps to it", () => {
  assertRoutes(
    [
      "apps/web/app/page.tsx",
      "apps/api/src/server.ts",
      "packages/schemas/src/index.ts",
      "deployments/base-sepolia/alpha-2.manifest.json",
      "contracts/src/protocol/BlinkMarkets.sol",
      "scripts/check-contracts.mjs",
      "scripts/foundry.mjs",
      "tests/alpha/web-live/main-path.live.ts",
    ],
    ["pnpm test:browsers:live"],
  );
  for (const path of ["docs/OPERATIONS.md", "README.md", "docs/ROADMAP.md", "tests/brier.test.ts", "tests/browser/footer.spec.ts"]) {
    assert.ok(!commandsFor([path]).includes("pnpm test:browsers:live"), path);
  }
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

test("the command says how CI runs the check: the selected tests, or the full pnpm check", () => {
  const selected = run("--files", "apps/web/app/page.tsx");
  assert.match(selected, /pnpm check:changed\n.*CI runs pnpm check:changed --ci --base <default branch>/);
  for (const path of ["package.json", "scripts/new-tool.ts"]) {
    const full = run("--files", path);
    assert.match(full, /every job runs in full/);
    assert.match(full, /^ {2}pnpm check$/m);
    assert.doesNotMatch(full, /^ {2}pnpm check:changed$/m);
  }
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
const selectedCheck = 'pnpm check:changed --ci --base "refs/remotes/origin/$DEFAULT_BRANCH"';

test("the table's commands equal the run commands of the CI jobs", () => {
  const ciCommands = new Set(commandsRun({}).map((entry) => entry.command));
  for (const entry of commandsRun({ "check-mode": "selected" })) ciCommands.add(entry.command);
  // A full run runs `pnpm check` as its steps and the unit test parts.
  if (fullCheck.every(({ command }) => ciCommands.has(command))) ciCommands.add("pnpm check");
  // `pnpm check` runs these itself, and CI repeats some of them as a prerequisite of a job.
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: Record<string, string>;
  };
  const insideCheck = new Set(packageJson.scripts.check!.split(" && "));
  const tableCommands = new Set(
    areas.filter((area) => area.perPush).flatMap((area) => area.commands),
  );
  for (const command of ciCommands) {
    // The pull request form of `pnpm check`: the same steps with the unit tests selected.
    if (insideCheck.has(command) || command === selectedCheck || command === unitPartCommand) continue;
    assert.ok(tableCommands.has(command), `CI runs "${command}" but the table in scripts/verify-plan-areas.mjs does not list it`);
  }
  for (const command of tableCommands) {
    assert.ok(ciCommands.has(command), `the table lists "${command}" but no CI job runs it`);
  }
});

test("every job an area names is a job of the workflow, and every planned job has an area", () => {
  const named = new Set(areas.filter((area) => area.perPush).flatMap((area) => area.ciJob.split(", ")));
  const jobs = Object.keys(workflow.jobs).filter((name) => name !== "changes" && name !== "ci-ok");
  assert.deepEqual([...named].sort(), jobs.sort());
});

const trackedFiles = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\0")
  .filter((path) => path !== "");

/**
 * What a pull request with `paths` starts, read from ci.yml with the outputs of the plan, against
 * what `verify:plan` lists for the same paths.
 */
function assertCiMatchesTable(paths: string[]): void {
  const label = paths.join(" ");
  const outputs = ciPlan({ eventName: "pull_request", paths, ignored: docsOnly.source }).outputs;
  const plan = planFor(paths, docsOnly);
  // The images, autonomous and site-walk rows have no job on a pull request.
  const perPush = new Set(areas.filter((area) => area.perPush).flatMap((area) => area.commands));
  const listed = new Set(plan.steps.map((step) => step.command).filter((command) => perPush.has(command)));
  const run = commandsRun(outputs);
  // `pnpm check` is, in a full run, its steps and the unit test parts, and in a selected run the
  // selection.
  const ofFullCheck = (entry: { job: string; command: string }) =>
    fullCheck.some((full) => full.job === entry.job && full.command === entry.command);
  const formOf = (entry: { job: string; command: string }) =>
    ofFullCheck(entry) || entry.command === selectedCheck ? "pnpm check" : entry.command;
  const commands = new Set(run.map(formOf));
  for (const command of listed) assert.ok(commands.has(command), `${label}: verify:plan lists "${command}", CI skips it`);
  for (const entry of run) {
    const { job, command } = entry;
    // A job repeats the contract compile as its prerequisite.
    if (listed.has(formOf(entry)) || command === "pnpm check:contracts") continue;
    assert.fail(`${label}: CI runs "${command}" in ${job}, verify:plan does not list it`);
  }
  const fullRan = run.filter(ofFullCheck).length;
  assert.ok(fullRan === 0 || fullRan === fullCheck.length, `${label}: a part of the full pnpm check`);
  const usedFull = fullRan === fullCheck.length;
  const usedSelected = run.some((entry) => entry.command === selectedCheck);
  if (plan.skipCheck) {
    assert.ok(!usedFull && !usedSelected, `${label}: documentation only, but the check job runs`);
  } else {
    assert.equal(usedFull, plan.full, `${label}: the full pnpm check`);
    assert.equal(usedSelected, !plan.full, `${label}: the selected tests`);
  }
}

test("CI runs for a change exactly what verify:plan lists, for every file of the repository", () => {
  assert.ok(trackedFiles.length > 500);
  for (const path of trackedFiles) assertCiMatchesTable([path]);
});

test("CI runs exactly what verify:plan lists for changes of several areas and new paths", () => {
  for (const paths of [
    ["apps/web/app/page.tsx", "packages/mechanism-model/src/index.ts"],
    ["apps/api/src/server.ts", "docs/ROADMAP.md"],
    ["packages/notifications/src/index.ts"],
    ["docs/ROADMAP.md", "AGENTS.md"],
    ["infra/Dockerfile.api"],
    ["scripts/ci-plan.mjs"],
  ]) {
    assertCiMatchesTable(paths);
  }
});

// The routing must over-approximate what each CI suite executes. These follow the import graph from
// the suite's entry files, so a new import that the table does not route fails here.
const repo = loadRepo();
const matching = (pattern: RegExp): string[] => [...repo.exists].filter((path) => pattern.test(path));

/**
 * Everything `entries` execute: imports and spawned scripts, plus the code files that the test
 * harness (tests/ and scripts/) names by their full path, which is how it starts the services.
 */
function executedBy(entries: string[]): string[] {
  const seeds = new Set(entries);
  for (;;) {
    const via = reachable(repo, [...seeds]);
    let added = false;
    for (const file of via.keys()) {
      if (!/^(tests|scripts)\//.test(file)) continue;
      for (const literal of repo.nodes.get(file)?.literals ?? []) {
        const path = literal.replace(/^(\.\.?\/)+/, "");
        if (repo.nodes.has(path) && !via.has(path)) {
          seeds.add(path);
          added = true;
        }
      }
    }
    if (!added) return [...via.keys()].filter((path) => repo.exists.has(path));
  }
}

const suites: Record<string, { entries: string[]; known: string[] }> = {
  contracts: {
    entries: matching(/^tests\/anvil\/.*\.test\.ts$/),
    // Read by path, which the import graph does not show: the migrations of the PGlite platform.
    known: matching(/^packages\/adapters\/migrations\//),
  },
  postgres: {
    entries: [...matching(/^tests\/postgres\/.*\.test\.ts$/), "tests/alpha/restore-drill.test.ts"],
    known: [...matching(/^packages\/adapters\/migrations\//), "tests/helpers/test-clock-overlay.sql"],
  },
  "alpha-local": {
    entries: ["tests/alpha/local-alpha.test.ts"],
    known: [
      ...matching(/^packages\/adapters\/migrations\//),
      "tests/helpers/test-clock-overlay.sql",
      "contracts/test/protocol/MockErc1271Wallet.sol",
    ],
  },
  services: {
    entries: ["scripts/build-services.mjs", "tests/service-build.test.mjs", ...matching(/^apps\/(api|worker|indexer)\/src\//)],
    known: matching(/^packages\/adapters\/migrations\//),
  },
  q13: { entries: ["scripts/q13/run-invariants.ts"], known: ["scripts/q13/criteria.json"] },
  "web-live": {
    // The site is built by a command, not imported, so its files are entries of their own.
    entries: [...matching(/^tests\/alpha\/web-live\//), ...matching(/^apps\/web\/.*\.(ts|tsx)$/)],
    known: [
      ...matching(/^packages\/adapters\/migrations\//),
      "tests/helpers/test-clock-overlay.sql",
      ...matching(/^deployments\/.*\.manifest\.json$/),
    ],
  },
  web: {
    entries: [...matching(/^apps\/web\/.*\.(ts|tsx)$/), ...matching(/^tests\/browser\//), "scripts/check-pages-export.mjs"],
    known: matching(/^deployments\/.*\.manifest\.json$/),
  },
};

for (const [id, { entries, known }] of Object.entries(suites)) {
  test(`the ${id} area routes every file its suite executes or reads by a fixed path`, () => {
    assert.ok(entries.length > 0);
    const area = areas.find((candidate) => candidate.id === id)!;
    const unrouted = [...executedBy(entries), ...known].filter(
      (path) => !area.paths.some((pattern) => pattern.test(path)),
    );
    assert.deepEqual(unrouted, [], `add these to the ${id} row of scripts/verify-plan-areas.mjs`);
    for (const path of known) assert.ok(repo.exists.has(path), `${path} no longer exists`);
  });
}

test("a path no row knows runs every per-push command, and one the check job covers does not", () => {
  const perPush = areas.filter((area) => area.perPush).flatMap((area) => area.commands);
  for (const path of ["packages/notifications/src/index.ts", "apps/admin/src/main.ts", "scripts/new-tool.ts", "Makefile"]) {
    const plan = planFor([path], docsOnly);
    assert.equal(plan.full, true, path);
    assert.deepEqual(new Set(plan.steps.map((step) => step.command)), new Set(perPush), path);
  }
  for (const path of ["tests/brier.test.ts", "docs/OPERATIONS.md", "video/src/time.ts", "README.md"]) {
    const plan = planFor([path], docsOnly);
    assert.equal(plan.full, false, path);
    assert.deepEqual(plan.steps.map((step) => step.command), ["pnpm check", conventionsCommand], path);
  }
});

test("the rows without a per-push job are exactly the autonomous, images and site-walk rows", () => {
  const without = areas.filter((area) => !area.perPush).map((area) => area.id).sort();
  assert.deepEqual(without, ["autonomous", "images", "site-walk"]);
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
