import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { outputNames } from "../scripts/ci-plan.mjs";
import {
  actions,
  browserPartCommand,
  ciText,
  commandsRun,
  conventionsCiRun,
  fullCheck,
  needsOf,
  parseCondition,
  shapeOfStep,
  unitPartCommand,
  unplannedJobs,
  workflow,
  workflowFiles,
  type Step,
  type Workflow,
} from "./helpers/ci-workflow.ts";

// The CI workflow is the one required status check of the pull-request flow
// (CONTRIBUTING.md). A required check that never reports blocks a pull request, so the
// workflow must always run on pull requests and finish in one always-running job, ci-ok.

// `conventions` is the one job that always runs; every other job is gated on the changes job.
const alwaysRun = "conventions";
const gated = Object.keys(workflow.jobs).filter((name) => !unplannedJobs.includes(name));

// The condition on a plan output that gates each job. `!= '...'`, not `== '...'`: an output the
// plan did not write runs the job.
const gates: Record<string, string> = {
  check: "needs.changes.outputs.check != 'false'",
  // A full run only; a selected one runs its test files in the `check` job.
  "unit-tests": "needs.changes.outputs.check-mode != 'selected'",
  "q13-invariants": "needs.changes.outputs.q13 != 'false'",
  postgres: "needs.changes.outputs.postgres != 'false'",
  "alpha-local": "needs.changes.outputs.alpha-local != 'false'",
  // The forge suites and the Anvil suites, side by side. Forge sees only Solidity.
  contracts: "needs.changes.outputs.solidity != 'false'",
  anvil: "needs.changes.outputs.contracts != 'false'",
  browsers: "needs.changes.outputs.web != 'false'",
  "web-live": "needs.changes.outputs.web-live != 'false'",
};

function stepRun(jobName: string, stepId: string): string {
  const step = workflow.jobs[jobName]?.steps?.find((s) => s.id === stepId);
  assert.ok(step?.run, `${jobName} has no step ${stepId} with a run script`);
  return step.run;
}

test("pull requests always start the workflow; pushes keep their ignored paths", () => {
  assert.ok(workflow.on.pull_request !== undefined, "pull_request trigger");
  assert.equal(
    workflow.on.pull_request?.["paths-ignore"],
    undefined,
    "a paths-ignore on pull_request leaves the required check unreported",
  );
  assert.deepEqual(workflow.on.push?.["paths-ignore"], [
    "docs/superpowers/**",
    "docs/*_PROGRESS.md",
    "docs/ROADMAP.md",
    "AGENTS.md",
    "docs/AGENT_PROCESS.md",
    "CONTRIBUTING.md",
    ".github/CODEOWNERS",
    ".github/pull_request_template.md",
  ]);
  assert.deepEqual(
    workflow.on.pull_request ?? {},
    {},
    "a filter on pull_request (paths, branches, types) leaves a pull request without the required check",
  );
  assert.ok(workflow.concurrency, "concurrency stays");
});

test("pushes run only on main, since every change arrives through a pull request", () => {
  assert.deepEqual(workflow.on.push?.branches, ["main"]);
});

test("no run script interpolates a ${{ }} expression; values come through env", () => {
  for (const { file, parsed } of workflowFiles()) {
    for (const [jobName, job] of Object.entries(parsed.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.run === undefined) continue;
        assert.ok(
          !step.run.includes("${{"),
          `${file} job ${jobName} interpolates an expression in a run script: ${step.run}`,
        );
      }
    }
  }
});

test("every job but changes, conventions and ci-ok needs changes and takes its condition from the plan", () => {
  assert.ok(workflow.jobs.changes, "a changes job exists");
  assert.ok(workflow.jobs["ci-ok"], "a ci-ok job exists");
  assert.deepEqual([...gated].sort(), Object.keys(gates).sort(), "a new job needs a gate in the plan");
  for (const name of gated) {
    const job = workflow.jobs[name]!;
    // GitHub skips a job whose needed job was skipped, and ci-ok takes a skip for a pass.
    assert.deepEqual(needsOf(job), ["changes"], `${name} needs changes and no other job, whose skip would skip it`);
    assert.equal(job.if, gates[name], `${name} is gated by the plan`);
  }
  assert.deepEqual(needsOf(workflow.jobs.changes!), []);
});

test("changes publishes every output of the plan, and the workflow reads no other", () => {
  assert.deepEqual(
    workflow.jobs.changes!.outputs,
    Object.fromEntries(outputNames.map((name) => [name, `\${{ steps.diff.outputs.${name} }}`])),
  );
  const read = [...ciText.matchAll(/needs\.changes\.outputs\.([a-z0-9-]+)/g)].map((match) => match[1]!);
  assert.ok(read.length >= outputNames.length);
  for (const name of read) assert.ok(outputNames.includes(name), `the plan has no output ${name}`);
});

test("no step of the plan's jobs has a condition that could skip it without the plan saying so", () => {
  for (const name of [...gated, alwaysRun]) {
    for (const step of workflow.jobs[name]!.steps ?? []) {
      if (step.if === undefined) continue;
      // The report upload follows a failure.
      if (step.if === "failure()") {
        assert.ok(!/^pnpm (test|check|build|q13|drill|alpha)/.test(step.run ?? ""), `${name}: ${step.run}`);
        continue;
      }
      assert.ok(outputNames.includes(parseCondition(step.if).output), `${name}: ${step.if}`);
    }
  }
});

// The setup action restores contracts/artifacts from a cache, so without its own `check:contracts` a
// job that reads the artifacts can still pass on a cache hit and fail only when the contracts change.
test("the forge suites follow the solidity output and the Anvil suites the contracts output, each in its own job", () => {
  const commands = (job: string, outputs: Record<string, string>) =>
    commandsRun(outputs).filter((entry) => entry.job === job).map((entry) => entry.command);
  const forge = ["pnpm check:contracts", "pnpm test:contracts", "pnpm test:contracts:seeds"];
  const anvil = ["pnpm check:contracts", "pnpm test:anvil"];
  // Nothing written (the plan failed), then a Solidity change and a full run.
  for (const outputs of [{}, { contracts: "true", solidity: "true" }]) {
    assert.deepEqual(commands("contracts", outputs), forge);
    assert.deepEqual(commands("anvil", outputs), anvil);
  }
  // A change outside Solidity cannot change what forge sees.
  assert.deepEqual(commands("contracts", { contracts: "true", solidity: "false" }), []);
  assert.deepEqual(commands("anvil", { contracts: "true", solidity: "false" }), anvil);
  assert.deepEqual(commands("contracts", { contracts: "false", solidity: "false" }), []);
  assert.deepEqual(commands("anvil", { contracts: "false", solidity: "false" }), []);
});

test("the changes job installs nothing", () => {
  assert.deepEqual(
    (workflow.jobs.changes!.steps ?? []).filter((step) => step.uses !== undefined).map((step) => step.uses),
    [actions.checkout],
    "the changes job uses one action, the checkout: update this test in tests/ci-workflow.test.ts if this change is intended",
  );
});

test("the changes job checks out the full history, which the plan diffs against", () => {
  const checkout = workflow.jobs.changes!.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout?.with?.["fetch-depth"], 0, "the plan diffs against the merge base with the default branch");
});

test("the check job runs the steps of pnpm check unless the plan says selected, then check:changed", () => {
  const job = workflow.jobs.check!;
  const steps = job.steps ?? [];
  const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout?.with?.["fetch-depth"], 0, "check:changed diffs against the base");
  const fullSteps = fullCheck.filter((entry) => entry.job === "check").map((entry) => entry.command);
  for (const command of fullSteps) {
    const step = steps.find((candidate) => candidate.run === command);
    assert.equal(step?.if, "needs.changes.outputs.check-mode != 'selected'", command);
  }
  const selected = steps.find((step) => step.run?.startsWith("pnpm check:changed"));
  assert.equal(selected?.run, 'pnpm check:changed --ci --base "refs/remotes/origin/$DEFAULT_BRANCH"');
  assert.equal(selected?.if, "needs.changes.outputs.check-mode == 'selected'");
  assert.deepEqual(selected?.env, { DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}" });
  const commands = (outputs: Record<string, string>) =>
    commandsRun(outputs).filter((entry) => entry.job === "check").map((entry) => entry.command);
  const webBuilds = ["pnpm build", "pnpm build:pages && node scripts/check-pages-export.mjs"];
  const builds = [...webBuilds, "pnpm build:services", "pnpm test:service-build"];
  // Nothing written (the plan failed): the full check and every build.
  assert.deepEqual(commands({}), [...fullSteps, ...builds]);
  const run = ['pnpm check:changed --ci --base "refs/remotes/origin/$DEFAULT_BRANCH"'];
  const selectedRun = (web: string, services: string) =>
    commands({ check: "true", "check-mode": "selected", web, services });
  assert.deepEqual(selectedRun("false", "false"), run);
  assert.deepEqual(selectedRun("true", "false"), [...run, ...webBuilds]);
  assert.deepEqual(selectedRun("false", "true"), [...run, "pnpm build:services", "pnpm test:service-build"]);
});

/** The matrix legs of the unit-tests job, each with the env GitHub would give its test step. */
function unitParts(): { step: Step; env: Record<string, string> }[] {
  const job = workflow.jobs["unit-tests"];
  assert.ok(job, "a unit-tests job exists");
  const parts = job.strategy?.matrix?.["part"] as number[];
  const step = job.steps?.find((candidate) => candidate.run?.includes("--test "));
  assert.ok(step, "the unit-tests job runs the tests");
  return parts.map((part) => ({
    step,
    env: stepEnv(step, { "matrix.part": String(part), "strategy.job-total": String(parts.length) }),
  }));
}

test("the unit-tests job splits pnpm test into parts numbered 1 to n, and runs every one to its end", () => {
  const job = workflow.jobs["unit-tests"];
  assert.ok(job, "a unit-tests job exists");
  const parts = job.strategy?.matrix?.["part"] as number[];
  assert.ok(parts.length >= 2, "more than one part");
  // No `include` or `exclude`, which would change the legs, and no leg cancels another.
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { part: parts.map((_, index) => index + 1) } });
  const steps = job.steps ?? [];
  assert.deepEqual(
    steps.map((step) => step.uses?.replace(/@.*/, "") ?? step.run),
    ["actions/checkout", "./.github/actions/setup", "pnpm check:contracts", unitPartCommand],
  );
  // Each step holds these keys and no other: an `if`, a `shell` (`bash -n` only parses the script),
  // an `env` or a `continue-on-error` can let a leg succeed without its tests.
  const stepKeys = [["uses", "with"], ["uses"], ["run"], ["env", "run"]];
  for (const [index, step] of steps.entries()) {
    assert.deepEqual(Object.keys(step).sort(), stepKeys[index], `the keys of unit-tests step ${index + 1}`);
  }
  assert.deepEqual(steps[0]?.with, { "fetch-depth": 0 }, "the tests read the history, as in the check job");
  // NODE_OPTIONS or a NODE_TEST_* variable changes which tests node runs.
  assert.deepEqual(Object.keys(steps[3]?.env ?? {}).sort(), ["PART", "PARTS"], "the variables of the test step");
  // The command is the `test` script with node's shard option, before the files: after them, node
  // hands it to the test file and every part runs the whole suite.
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const test = manifest.scripts["test"]!;
  assert.ok(test.includes(" --test "), test);
  assert.equal(unitPartCommand, `pnpm exec ${test.replace(" --test ", ' --test --test-shard="$PART/$PARTS" ')}`);
  assert.deepEqual(
    unitParts().map((leg) => leg.env),
    parts.map((part) => ({ PART: String(part), PARTS: String(parts.length) })),
  );
});

// ci-ok takes the success of unit-tests as proof that the suite ran. A setting above the steps can
// break that with every step as it was: `NODE_OPTIONS=--test-only` lets a failing test file exit 0,
// and a default shell of `bash -n {0}` runs nothing.
test("nothing above the steps of unit-tests changes what they run", () => {
  for (const key of ["env", "defaults"]) {
    assert.ok(!(key in workflow), `the workflow has a top-level ${key}, which reaches the unit-tests steps`);
  }
  const job = workflow.jobs["unit-tests"];
  assert.ok(job, "a unit-tests job exists");
  assert.deepEqual(
    Object.keys(job).sort(),
    ["if", "needs", "runs-on", "steps", "strategy", "timeout-minutes"],
    "the keys of the unit-tests job",
  );
});

/**
 * Runs the test step of every part, as the workflow writes it, in a directory that holds one stub
 * for each name in `files`, and returns the files each part ran.
 */
function filesOfParts(files: string[]): string[][] {
  const dir = mkdtempSync(join(tmpdir(), "ci-parts-"));
  try {
    const write = (path: string, content: string, mode = 0o644) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content, { mode });
    };
    write("package.json", '{ "type": "module" }\n');
    for (const file of files) {
      write(
        file,
        `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.PART_LOG, ${JSON.stringify(`${file}\n`)});\n`,
      );
    }
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(realpathSync("node_modules/tsx"), join(dir, "node_modules/tsx"), "junction");
    // `pnpm exec <command>` is the command, with the pinned Node on the path.
    write("bin/pnpm", '#!/bin/sh\n[ "$1" = exec ] || exit 64\nshift\nexec "$@"\n', 0o755);
    // Inside a test run, `node --test` would skip the files it is given and pass.
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const path = [join(dir, "bin"), dirname(process.execPath), env["PATH"]].join(delimiter);
    return unitParts().map((leg, index) => {
      const log = join(dir, `part-${index + 1}.log`);
      writeFileSync(log, "");
      const result = spawnSync("bash", ["-e", "-c", leg.step.run!], {
        cwd: dir,
        env: { ...env, ...leg.env, PATH: path, PART_LOG: log },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `part ${index + 1}: ${result.stderr}${result.stdout}`);
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the parts together run every unit test file once, a new one included", () => {
  const onDisk = readdirSync("tests")
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => `tests/${name}`);
  assert.ok(onDisk.length > 100, "the real suite");
  // A file added at each end of the sorted list, with no list to edit.
  const expected = [...onDisk, "tests/0-new.test.ts", "tests/zz-new.test.ts"].sort();
  const parts = filesOfParts(expected);
  // Each name once: a file in no part is missing here, a file in two parts appears twice.
  assert.deepEqual(parts.flat().sort(), expected);
  for (const [index, files] of parts.entries()) assert.ok(files.length > 0, `part ${index + 1} runs nothing`);
});

test("a person can start the full set, and doing so cancels no push run", () => {
  assert.ok("workflow_dispatch" in workflow.on, "workflow_dispatch trigger");
  assert.match(
    workflow.concurrency?.group ?? "",
    /github\.event_name == 'workflow_dispatch'/,
    "a manual run on main has its own group, so it does not cancel the push run that pages.yml waits for",
  );
});

// A workflow-level concurrency group is taken when a run starts, before the condition of any job,
// and keeps only one pending run. Every completed CI run on main starts pages.yml, so a run whose
// jobs all skip must stay out of the group the deploys wait in, or it cancels the waiting one.
test("a Pages run that deploys nothing does not take the concurrency group of the deploys", () => {
  const pages = parse(readFileSync(".github/workflows/pages.yml", "utf8")) as Workflow;
  const gate = pages.jobs.changes!.if!;
  const group = /^\$\{\{ (.+) \}\}$/.exec(pages.concurrency?.group ?? "")?.[1];
  assert.ok(group, "the group is an expression");
  assert.equal(pages.concurrency?.["cancel-in-progress"], false, "a deploy that runs is not cancelled");
  // The two expressions use only what GitHub and JavaScript read alike, and format().
  const evaluate = (expression: string, github: unknown): unknown =>
    new Function("github", "format", `return (${expression});`)(github, (text: string, value: unknown) =>
      text.replace("{0}", String(value)),
    );
  const runs: [label: string, eventName: string, ciRun: Record<string, string> | undefined, deploys: boolean][] = [
    ["a green push run of CI", "workflow_run", { conclusion: "success", event: "push" }, true],
    ["a red push run", "workflow_run", { conclusion: "failure", event: "push" }, false],
    ["a cancelled push run", "workflow_run", { conclusion: "cancelled", event: "push" }, false],
    ["a manual CI run on main", "workflow_run", { conclusion: "success", event: "workflow_dispatch" }, false],
    ["a pull request from a branch named main", "workflow_run", { conclusion: "success", event: "pull_request" }, false],
    ["a manual deploy", "workflow_dispatch", undefined, true],
  ];
  for (const [label, eventName, ciRun, deploys] of runs) {
    const github = { event_name: eventName, run_id: 7, event: { workflow_run: ciRun } };
    assert.equal(evaluate(gate, github), deploys, label);
    assert.equal(evaluate(group, github), deploys ? "pages" : "pages-skipped-7", label);
  }
  // A skipped changes job skips the rest: each needs it, and none runs whatever its needs did.
  for (const [name, job] of Object.entries(pages.jobs)) {
    if (name === "changes") continue;
    assert.ok(needsOf(job).length > 0, `${name} needs an earlier job`);
    assert.doesNotMatch(job.if ?? "", /always\(\)|failure\(\)|cancelled\(\)/, name);
  }
});

// The website is not handed out as a package, so a deploy leaves a tag, the baseline of the next one, and no release.
test("no workflow makes a GitHub Release, and the Pages tag job still pushes the site tag", () => {
  // `gh release`, also with flags between the two words (`gh -R owner/repo release`), and the API path.
  const release = /\bgh(?:\s+-[\w-]+(?:(?:=|\s+)[^\s;&|-][^\s;&|]*)?)*\s+release\b|\/releases\b/;
  for (const { file, parsed } of workflowFiles()) {
    for (const job of Object.values(parsed.jobs)) {
      for (const step of job.steps ?? []) {
        assert.doesNotMatch(step.run ?? "", release, file);
        assert.doesNotMatch(step.uses ?? "", /release/i, file);
      }
    }
  }
  const pages = parse(readFileSync(".github/workflows/pages.yml", "utf8")) as Workflow;
  const script = (pages.jobs.tag?.steps ?? []).map((step) => step.run ?? "").join("\n");
  assert.match(script, /tag -a "\$tag" -F /, "the tag is annotated");
  assert.match(script, /git push origin "refs\/tags\/\$tag"/);
});

// Green has to mean that the site of this deploy was walked, and what the walk saw has to be there to look at.
test("the walk job goes through the deployed build after the deploy, cannot write, and keeps what it saw", () => {
  const pages = parse(readFileSync(".github/workflows/pages.yml", "utf8")) as Workflow;
  const walk = pages.jobs["walk"]!;
  assert.deepEqual([...needsOf(walk)].sort(), ["build", "changes", "deploy"]);
  assert.equal(walk.if, undefined, "every deploy is walked");
  for (const entry of [walk, ...walk.steps!]) assert.ok(!("continue-on-error" in entry), "a walk that fails is red");
  assert.deepEqual(walk.permissions, { contents: "read" });
  assert.deepEqual(walk.steps!.map(shapeOfStep), [
    `uses with(ref) | ${actions.checkout}`,
    `uses | ${actions.setup}`,
    'env(SITE_BUILD_ID SIZE) run | pnpm walk:site --project="$SIZE"',
    `if name uses with(name path retention-days) | ${actions.uploadArtifact}`,
  ]);
  assert.equal(walk.steps![0]!.with!["ref"], "${{ needs.changes.outputs.sha }}", "the walk of the deployed commit");
  assert.equal(walk.steps![3]!.if, "always()", "a green walk is looked at too");
  assert.deepEqual(walk.steps![3]!.with, { name: "site-walk-${{ matrix.size }}", path: "test-results/site-walk", "retention-days": 14 });
  // Each size that the config has is walked, on a runner of its own.
  const config = readFileSync("tests/site-walk/playwright.config.ts", "utf8");
  const sizes = [...config.matchAll(/\{ name: "(\w+)", use: /g)].map((match) => match[1]!);
  assert.deepEqual(walk.strategy, { "fail-fast": false, matrix: { size: sizes } });
  assert.ok(sizes.length > 1 && config.includes('outputDir: "../../test-results/site-walk"'));
  assert.equal(walk.steps![2]!.env!["SIZE"], "${{ matrix.size }}");

  // The id goes from the build through the two outputs to the walk, which without it takes any page that is served.
  const build = pages.jobs["build"]!;
  assert.equal(walk.steps![2]!.env!["SITE_BUILD_ID"], "${{ needs.build.outputs.build-id }}");
  assert.deepEqual(build.outputs, { "build-id": "${{ steps.build.outputs.id }}" });
  const runs = build.steps!.map((step) => step.run ?? "");
  const at = build.steps!.findIndex((step) => step.id === "build");
  assert.ok(at > runs.indexOf("pnpm build:pages") && runs.includes("pnpm build:pages"), "the id is read after the build");
  const root = mkdtempSync(join(tmpdir(), "blink-build-id-"));
  try {
    const output = join(root, "output");
    const read = () => spawnSync("bash", ["-e", "-c", runs[at]!], { cwd: root, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: "utf8" });
    assert.notEqual(read().status, 0, "a build without an id fails the job");
    mkdirSync(join(root, "apps/web/.next"), { recursive: true });
    writeFileSync(join(root, "apps/web/.next/BUILD_ID"), "Xe-JujRyCBWMCntbu4pjQ");
    const result = read();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, "utf8"), "id=Xe-JujRyCBWMCntbu4pjQ\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The image holds the browsers and their system packages for one Playwright version, so a version
// bump has to move the image with it.
test("the browsers, web-live and walk jobs run in the Playwright image of the pinned version and install no browser", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { devDependencies: Record<string, string> };
  const version = manifest.devDependencies["@playwright/test"]!;
  assert.match(version, /^\d+\.\d+\.\d+$/, "an exact version, so one image matches it");
  const pages = parse(readFileSync(".github/workflows/pages.yml", "utf8")) as Workflow;
  for (const [name, job] of Object.entries({
    browsers: workflow.jobs["browsers"]!,
    "web-live": workflow.jobs["web-live"]!,
    walk: pages.jobs["walk"]!,
  })) {
    // The user owns the workspace and HOME, which Firefox requires; Chromium needs the host's IPC.
    assert.deepEqual(
      job.container,
      { image: `mcr.microsoft.com/playwright:v${version}-noble`, options: "--user 1001 --ipc=host" },
      name,
    );
    for (const step of job.steps ?? []) assert.doesNotMatch(step.run ?? "", /playwright (install|install-deps)/);
  }
});

test("the browsers job splits the suite into parts numbered 1 to n that together run every test once", () => {
  const job = workflow.jobs["browsers"]!;
  const parts = job.strategy?.matrix?.["part"] as number[];
  assert.ok(parts.length >= 2, "more than one part");
  // No `include` or `exclude`, which would change the legs, and no leg cancels another.
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { part: parts.map((_, index) => index + 1) } });
  const step = job.steps?.find((candidate) => candidate.run === browserPartCommand);
  assert.ok(step, "the browsers job runs the tests");
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const suite = manifest.scripts["test:browsers"]!;
  /** The tests that the suite's command lists with these arguments; `--list` starts no browser and no server. */
  const listed = (args: string, env: Record<string, string> = {}) => {
    const result = spawnSync("bash", ["-e", "-c", `node_modules/.bin/${suite} --list --reporter=list ${args}`], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout.split("\n").filter((line) => line.includes(" › "));
  };
  const all = listed("");
  assert.ok(all.length > 1000, `the whole suite lists ${all.length} tests`);
  // What the step adds to the script, with the variables GitHub gives each part.
  const option = browserPartCommand.replace("pnpm test:browsers ", "");
  const inParts = parts.map((part) =>
    listed(option, stepEnv(step, { "matrix.part": String(part), "strategy.job-total": String(parts.length) })),
  );
  assert.deepEqual(inParts.flat().sort(), [...all].sort());
  for (const part of inParts) assert.ok(part.length < all.length * 0.6, "the parts are about even");
});

/** The names under which the jobs of a workflow upload artifacts in one run, a job with a matrix once for each leg. */
function artifactNames({ jobs }: Workflow): string[] {
  return Object.entries(jobs).flatMap(([job, { steps = [], strategy }]) => {
    const legs = Object.entries(strategy?.matrix ?? {}).reduce<Record<string, string>[]>(
      (all, [key, values]) => all.flatMap((leg) => (values as unknown[]).map((value) => ({ ...leg, [`matrix.${key}`]: String(value) }))),
      [{}],
    );
    return steps
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"))
      .flatMap((step) =>
        legs.map((leg) =>
          String(step.with?.["name"] ?? "artifact").replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression: string) => {
            assert.ok(expression in leg, `the artifact name of ${job} reads ${expression}, which this test does not know`);
            return leg[expression]!;
          }),
        ),
      );
  });
}

// GitHub takes a name once in a run: a second upload under it fails, so the report of a second failed part is lost.
test("every artifact that a run uploads has a name of its own, each part of the browsers job too", () => {
  for (const { file, parsed } of workflowFiles()) {
    const names = artifactNames(parsed);
    assert.deepEqual(names.filter((name, index) => names.indexOf(name) !== index), [], `${file} uploads two artifacts under one name`);
  }
  const parts = workflow.jobs["browsers"]!.strategy?.matrix?.["part"] as number[];
  assert.deepEqual(artifactNames({ ...workflow, jobs: { browsers: workflow.jobs["browsers"]! } }), parts.map((part) => `playwright-report-${part}`));
});

test("the web-live job has the database of the alpha-local job, reached by the name of its service", () => {
  const job = workflow.jobs["web-live"]!;
  const local = workflow.jobs["alpha-local"]!;
  assert.deepEqual(job.services, local.services);
  assert.equal(
    job.env?.["TEST_POSTGRES_ADMIN_URL"],
    local.env?.["TEST_POSTGRES_ADMIN_URL"]?.replace("@127.0.0.1:", "@postgres:"),
    "in a job container the database is not on 127.0.0.1",
  );
});

// With continue-on-error a failed step or job reports success, so ci-ok passes what failed.
test("no job and no step of the workflow, or of its setup action, may fail and pass", () => {
  const action = parse(readFileSync(".github/actions/setup/action.yml", "utf8")) as { runs: { steps: Step[] } };
  const entries: [label: string, entry: object][] = [
    ...Object.entries(workflow.jobs).flatMap(([name, job]): [string, object][] => [
      [name, job],
      ...(job.steps ?? []).map((step, index): [string, object] => [`${name} step ${index + 1}`, step]),
    ]),
    ...action.runs.steps.map((step, index): [string, object] => [`setup action step ${index + 1}`, step]),
  ];
  for (const [label, entry] of entries) assert.ok(!("continue-on-error" in entry), label);
});

test("ci-ok always runs and needs every other job", () => {
  const ciOk = workflow.jobs["ci-ok"]!;
  assert.match(String(ciOk.if), /always\(\)/);
  assert.deepEqual(
    [...needsOf(ciOk)].sort(),
    ["changes", alwaysRun, ...gated].sort(),
  );
});

// ci-ok is the gate. A `shell` of `bash -n {0}` only parses its verdict, a skipped step leaves the
// job green, and a variable such as BASH_ENV changes what the script does, so the job and its step
// hold these keys and no other. A top-level env or defaults is refused above, by "nothing above the
// steps of unit-tests changes what they run".
test("the verdict of ci-ok runs as written, and nothing around it can pass it unread", () => {
  const ciOk = workflow.jobs["ci-ok"]!;
  assert.deepEqual(Object.keys(ciOk).sort(), ["if", "needs", "runs-on", "steps", "timeout-minutes"], "the keys of the ci-ok job");
  assert.equal(ciOk.if, "always()", "ci-ok runs whatever the jobs it needs did");
  assert.equal(ciOk.steps?.length, 1, "ci-ok is one step, the verdict");
  const verdict = ciOk.steps[0]!;
  assert.deepEqual(Object.keys(verdict).sort(), ["env", "id", "run"], "the keys of the verdict step");
  assert.deepEqual(
    Object.keys(verdict.env ?? {}).sort(),
    ["CHECK_MODE", "NEEDS_RESULTS", "UNIT_TESTS_RESULT"],
    "the variables of the verdict step",
  );
});

/** A job's keys, with the names under `env` and the runner it asks for. */
function shapeOfJob(job: object): string {
  return Object.entries(job)
    .map(([key, value]) => {
      if (key === "env") return `env(${Object.keys(value as object).sort().join(" ")})`;
      return key === "runs-on" ? `runs-on(${String(value)})` : key;
    })
    .sort()
    .join(" ");
}

// The table of ci.yml. A key that is not here (`shell`, `continue-on-error`, `if`, `env`,
// `working-directory`, `defaults`, `with: ref`, ...) can let a job pass without its work, so a new
// job, step or key is an edit here. Timeouts, matrix sizes and other values are not held.
const planned = "if needs runs-on(ubuntu-latest) steps timeout-minutes";
const withServices = "env(TEST_POSTGRES_ADMIN_URL) if needs runs-on(ubuntu-latest) services steps timeout-minutes";
const fullCheckout = `uses with(fetch-depth) | ${actions.checkout}`;
const checkout = `uses | ${actions.checkout}`;
const setup = `uses | ${actions.setup}`;
const table: Record<string, { job: string; steps: string[] }> = {
  changes: {
    job: "outputs runs-on(ubuntu-latest) steps timeout-minutes",
    steps: [fullCheckout, "env(DEFAULT_BRANCH EVENT_NAME HEAD_REF HEAD_SHA) id run | id diff"],
  },
  conventions: {
    job: "env(BLINK_REQUIRE_MIGRATION_BASELINE) runs-on(ubuntu-latest) steps timeout-minutes",
    steps: [fullCheckout, setup, `run | ${conventionsCiRun}`],
  },
  check: {
    job: planned,
    steps: [
      fullCheckout,
      setup,
      "if run | pnpm typecheck",
      "if run | pnpm lint",
      "if run | pnpm check:contracts",
      "if run | pnpm check:boundaries",
      'env(DEFAULT_BRANCH) if run | pnpm check:changed --ci --base "refs/remotes/origin/$DEFAULT_BRANCH"',
      "if run | pnpm build",
      "if name run | pnpm build:pages && node scripts/check-pages-export.mjs",
      "if run | pnpm build:services",
      "if run | pnpm test:service-build",
    ],
  },
  "unit-tests": {
    job: "if needs runs-on(ubuntu-latest) steps strategy timeout-minutes",
    steps: [fullCheckout, setup, "run | pnpm check:contracts", `env(PART PARTS) run | ${unitPartCommand}`],
  },
  "q13-invariants": {
    job: planned,
    steps: [checkout, setup, "run | pnpm q13:invariants -- --scenarios 10000 --seed 1"],
  },
  postgres: {
    job: withServices,
    steps: [checkout, setup, "run | pnpm check:contracts", "run | pnpm test:postgres", "run | pnpm drill:restore:test"],
  },
  "alpha-local": { job: withServices, steps: [checkout, setup, "run | pnpm alpha:local"] },
  contracts: {
    job: planned,
    steps: [
      checkout,
      setup,
      "run | pnpm check:contracts",
      "run | pnpm test:contracts",
      "run | pnpm test:contracts:seeds",
    ],
  },
  anvil: { job: planned, steps: [checkout, setup, "run | pnpm check:contracts", "run | pnpm test:anvil"] },
  browsers: {
    job: "container if needs runs-on(ubuntu-latest) steps strategy timeout-minutes",
    steps: [
      checkout,
      setup,
      `env(PART PARTS) run | ${browserPartCommand}`,
      `if name uses with(name path retention-days) | ${actions.uploadArtifact}`,
    ],
  },
  "web-live": {
    job: "container env(TEST_POSTGRES_ADMIN_URL) if needs runs-on(ubuntu-latest) services steps timeout-minutes",
    steps: [
      checkout,
      setup,
      "run | pnpm test:browsers:live",
      `if name uses with(name path retention-days) | ${actions.uploadArtifact}`,
    ],
  },
  "ci-ok": {
    job: "if needs runs-on(ubuntu-latest) steps timeout-minutes",
    steps: ["env(CHECK_MODE NEEDS_RESULTS UNIT_TESTS_RESULT) id run | id verdict"],
  },
};

test("every job and step of ci.yml has the keys, variables, action and runner that the table allows", () => {
  const update = "update the table in tests/ci-workflow.test.ts if this change is intended";
  assert.deepEqual(Object.keys(workflow.jobs).sort(), Object.keys(table).sort(), `the jobs of ci.yml: ${update}`);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const held = table[name]!;
    assert.equal(shapeOfJob(job), held.job, `the keys of job ${name}: ${update}`);
    const steps = (job.steps ?? []).map(shapeOfStep);
    for (let index = 0; index < Math.max(steps.length, held.steps.length); index++) {
      assert.equal(steps[index], held.steps[index], `job ${name}, step ${index + 1}: ${update}`);
    }
  }
});

test("every workflow and the setup action use only the listed actions, at the listed versions", () => {
  const files = [
    ...workflowFiles().map(({ file }) => file),
    ".github/actions/setup/action.yml",
  ];
  for (const file of files) {
    const parsed = parse(readFileSync(file, "utf8")) as Partial<Workflow> & { runs?: { steps: Step[] } };
    const jobs: { uses?: string; steps?: Step[] }[] = [...Object.values(parsed.jobs ?? {}), parsed.runs ?? {}];
    for (const uses of jobs.flatMap((job) => [job.uses, ...(job.steps ?? []).map((step) => step.uses)])) {
      if (uses === undefined) continue;
      assert.ok(
        Object.values(actions).includes(uses),
        `${file} uses ${uses}: add it to, or bump it in, the actions list in tests/helpers/ci-workflow.ts`,
      );
    }
  }
});

// The branch rule of main requires a check named ci-ok, and a job reports under its `name`, or its
// id without one. A second job by that name, in any workflow, reports under the required name.
test("only the ci-ok job of ci.yml reports a check named ci-ok", () => {
  for (const { file: path, parsed } of workflowFiles()) {
    const file = path.replace(".github/workflows/", "");
    for (const [id, job] of Object.entries(parsed.jobs as Record<string, { name?: string }>)) {
      // An expression can evaluate to any name.
      assert.ok(!String(job.name ?? "").includes("${{"), `${file} job ${id}: write its name out, without an expression`);
      if (file === "ci.yml" && id === "ci-ok") {
        assert.equal(job.name, undefined, "ci-ok has no name, so it reports as ci-ok, which the branch rule requires");
      } else {
        assert.ok(id !== "ci-ok" && job.name !== "ci-ok", `${file} job ${id} reports as ci-ok: give it another id and name`);
      }
    }
  }
});

// A step can also report a check or a commit status named ci-ok through the API, with a token that
// may write checks or statuses. A workflow without `permissions` takes the repository's default.
test("no workflow gives its token the right to report a check or a commit status", () => {
  for (const { file, parsed } of workflowFiles()) {
    assert.ok(parsed.permissions, `${file}: state its top-level permissions; the default may let it report ci-ok`);
    const scopes = [parsed, ...Object.values(parsed.jobs)].map((entry) => entry.permissions ?? {});
    for (const permissions of scopes) {
      const writes =
        typeof permissions === "string"
          ? permissions !== "read-all"
          : ["checks", "statuses"].some((scope) => !["read", "none", undefined].includes((permissions as Record<string, string>)[scope]));
      assert.ok(!writes, `${file}: remove the write of checks or statuses, with which a step can report ci-ok`);
    }
  }
});

// The lints police the documentation files that a docs-only pull request changes, and `pnpm check`
// is skipped for those, so they run in a job of their own on every pull request.
test("the conventions job lints every pull request, whatever the changes job says", () => {
  const job = workflow.jobs[alwaysRun];
  assert.ok(job, "a conventions job exists");
  assert.equal(job.if, undefined, "no condition, so docs-only pull requests are linted too");
  assert.ok(!needsOf(job).includes("changes"), "it does not wait for the changes job");
  assert.ok(
    (job.steps ?? []).some(
      (step) => step.run?.trim() === conventionsCiRun,
    ),
    "it runs the conventions test, with the variables that skip tests removed",
  );
  assert.ok(
    (job.steps ?? []).some((step) => step.uses === "./.github/actions/setup"),
    "it uses the shared setup action",
  );
  assert.ok(needsOf(workflow.jobs["ci-ok"]!).includes(alwaysRun), "ci-ok needs it");
});

// The migration baseline compares against the merge base of main and HEAD, so the job needs the
// full history, and a missing base must fail there instead of skipping silently (the shallow
// default checkout has no origin/main, so the check would never run).
test("the conventions job fetches the history and requires the migration baseline", () => {
  const job = workflow.jobs[alwaysRun]!;
  const checkout = (job.steps ?? []).find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.ok(checkout, "it checks the repository out");
  assert.equal(checkout.with?.["fetch-depth"], 0, "full history, so the merge base with origin/main is reachable");
  assert.equal(String(job.env?.BLINK_REQUIRE_MIGRATION_BASELINE), "1", "a missing base fails the job");
});

/** The verdict step with its env answered as GitHub would for these results of the needed jobs. */
function runCiOk(results: string[], { checkMode = "selected", unitTests = "skipped" } = {}) {
  const script = stepRun("ci-ok", "verdict");
  const step = workflow.jobs["ci-ok"]!.steps!.find((candidate) => candidate.id === "verdict")!;
  return spawnSync("bash", ["-c", script], {
    env: {
      ...process.env,
      ...stepEnv(step, {
        "join(needs.*.result, ' ')": results.join(" "),
        "needs.changes.outputs.check-mode": checkMode,
        "needs.unit-tests.result": unitTests,
      }),
    },
    encoding: "utf8",
  });
}

test("ci-ok fails on a failed or cancelled job and accepts skipped ones", () => {
  assert.equal(runCiOk(["success", "success", "skipped"]).status, 0);
  assert.equal(runCiOk(["success", "skipped", "skipped"]).status, 0);
  assert.notEqual(runCiOk(["success", "failure", "skipped"]).status, 0);
  assert.notEqual(runCiOk(["success", "cancelled", "success"]).status, 0);
  assert.notEqual(runCiOk(["failure", "skipped", "skipped"]).status, 0);
});

// In a full run the parts are the unit tests, so a part that did not run is not a pass, though a
// skipped job is one everywhere else. A matrix job succeeds only when every leg did.
test("ci-ok fails a full run unless the unit test parts passed", () => {
  const passed = ["success", "success", "success"];
  for (const checkMode of ["full", ""]) {
    assert.equal(runCiOk(passed, { checkMode, unitTests: "success" }).status, 0, checkMode);
    for (const unitTests of ["skipped", "cancelled", "failure", ""]) {
      const run = runCiOk(passed, { checkMode, unitTests });
      assert.notEqual(run.status, 0, `${checkMode}: ${unitTests}`);
      assert.match(run.stdout, /unit-tests/, `${checkMode}: ${unitTests}`);
    }
  }
  // A selected run has no parts: the check job runs its tests.
  assert.equal(runCiOk(["success", "success", "skipped"], { checkMode: "selected", unitTests: "skipped" }).status, 0);
});

// The base of a pull request is another task branch when it is stacked, and retargeting it to main
// later starts no new run, so nothing may be judged against that base.
test("neither the plan nor the check job reads the pull request's own base", () => {
  assert.doesNotMatch(ciText, /github\.base_ref|pull_request\.base\b/);
});

// The step's env, with every expression answered from a fake event, so a run takes each value
// from where the workflow takes it.
function stepEnv(step: Step, event: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(step.env ?? {}).map(([name, value]) => {
      const expression = /^\$\{\{ (.+) \}\}$/.exec(value)?.[1];
      assert.ok(expression !== undefined && expression in event, `${name}: the fake event does not answer ${value}`);
      return [name, event[expression]!];
    }),
  );
}

// Run the changes script against a throwaway repository, where refs/remotes/origin/main is main.
// Options: `moves` renames tracked files on the topic branch (git mv); `baseAdvance` adds a
// commit to main after the topic branched, the way main moves on under an open pull request;
// `parent` puts a commit on another task branch and stacks the topic on it, so that branch is
// the pull request's base.
// `code` is the old docs-only question, read from the plan: whether the `check` job runs.
const codeOf = (output: string): string => {
  const lines = output.split("\n");
  return lines.find((line) => line.startsWith("check="))?.replace("check=", "code=") ?? "";
};

function classify(
  eventName: string,
  files: Record<string, string | null>,
  options: {
    moves?: Record<string, string>;
    baseAdvance?: Record<string, string>;
    parent?: Record<string, string>;
    headRef?: string;
  } = {},
): string {
  const run = classifyResult(eventName, files, options);
  assert.equal(run.status, 0, run.stderr);
  return codeOf(run.output);
}

// The same run, returning the exit status and stderr so a test can expect a failure.
function classifyResult(
  eventName: string,
  files: Record<string, string | null>,
  options: {
    moves?: Record<string, string>;
    baseAdvance?: Record<string, string>;
    parent?: Record<string, string>;
    headRef?: string;
    planScripts?: boolean;
    defaultBranch?: string;
  } = {},
): { status: number | null; stderr: string; stdout: string; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "ci-changes-"));
  try {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "ci test",
      GIT_AUTHOR_EMAIL: "ci-test@example.invalid",
      GIT_COMMITTER_NAME: "ci test",
      GIT_COMMITTER_EMAIL: "ci-test@example.invalid",
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    // The step runs the plan script of the checked-out tree.
    if (options.planScripts !== false) {
      mkdirSync(join(dir, "scripts"));
      for (const name of ["ci-plan.mjs", "verify-plan-areas.mjs"]) {
        copyFileSync(join("scripts", name), join(dir, "scripts", name));
      }
    }
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const commit = (changes: Record<string, string>, message: string) => {
      for (const [path, content] of Object.entries(changes)) {
        execFileSync("mkdir", ["-p", join(dir, path, "..")]);
        writeFileSync(join(dir, path), content);
      }
      git("add", "-A");
      git("commit", "-q", "-m", message);
    };
    let base = git("rev-parse", "HEAD");
    if (options.parent !== undefined) {
      git("checkout", "-q", "-b", "parent");
      commit(options.parent, "parent task");
      base = git("rev-parse", "HEAD");
    }
    git("checkout", "-q", "-b", "topic");
    for (const [from, to] of Object.entries(options.moves ?? {})) {
      execFileSync("mkdir", ["-p", join(dir, to, "..")]);
      git("mv", from, to);
    }
    for (const [path, content] of Object.entries(files)) {
      const full = join(dir, path);
      if (content === null) {
        rmSync(full);
      } else {
        execFileSync("mkdir", ["-p", join(full, "..")]);
        writeFileSync(full, content);
      }
    }
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    const head = git("rev-parse", "HEAD");
    if (options.baseAdvance !== undefined) {
      git("checkout", "-q", "main");
      commit(options.baseAdvance, "main moves on");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      base = git("rev-parse", "HEAD");
      git("checkout", "-q", "topic");
    }
    const output = join(dir, ".gh-output");
    writeFileSync(output, "");
    const step = workflow.jobs.changes!.steps!.find((candidate) => candidate.id === "diff")!;
    const result = spawnSync("bash", ["-c", stepRun("changes", "diff")], {
      cwd: dir,
      env: {
        ...env,
        ...stepEnv(step, {
          "github.event_name": eventName,
          "github.event.repository.default_branch": options.defaultBranch ?? "main",
          "github.event.pull_request.base.sha": base,
          "github.event.pull_request.head.sha": head,
          "github.head_ref": options.headRef ?? "docs/example-topic",
        }),
        GITHUB_OUTPUT: output,
      },
      encoding: "utf8",
    });
    return {
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
      output: readFileSync(output, "utf8").trim(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("changes reports code=false only when a pull request touches nothing but ignored paths", () => {
  const docsOnly = {
    "docs/superpowers/plans/x.md": "x\n",
    "docs/Q13_SIMULATION_PROGRESS.md": "x\n",
    "docs/ROADMAP.md": "x\n",
    "AGENTS.md": "x\n",
    "docs/AGENT_PROCESS.md": "x\n",
    "CONTRIBUTING.md": "x\n",
    ".github/CODEOWNERS": "x\n",
    ".github/pull_request_template.md": "x\n",
  };
  assert.equal(classify("pull_request", docsOnly), "code=false");
  for (const path of [
    "README.md",
    "docs/DEVELOPMENT.md",
    "docs/adr/0003-x.md",
    "docs/nested/dir/X_PROGRESS.md",
    ".github/workflows/ci.yml",
    "contracts/src/A.sol",
    "packages/adapters/migrations/0099_x.sql",
  ]) {
    assert.equal(
      classify("pull_request", { ...docsOnly, [path]: "x\n" }),
      "code=true",
      path,
    );
  }
});

test("changes counts a deletion outside the ignored paths and every non-pull-request event as code", () => {
  assert.equal(
    classify("pull_request", { "seed.txt": null }),
    "code=true",
    "deleting a tracked file outside the ignored paths is code",
  );
  assert.equal(classify("push", { "AGENTS.md": "x\n" }), "code=true");
  assert.equal(classify("workflow_dispatch", { "AGENTS.md": "x\n" }), "code=true");
});

// The job runs the plan script of the pull request itself. A change to the plan is judged without
// it, so a broken or too narrow new plan cannot skip the checks that would show it.
test("a pull request that changes the plan is not judged by it: no output, so everything runs", () => {
  // Each is a plan that works and skips the check job, so only the guard keeps it from deciding.
  const skipsCheck: Record<string, string> = {
    "scripts/ci-plan.mjs":
      'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.GITHUB_OUTPUT, "check=false\\n");\n',
    "scripts/verify-plan-areas.mjs":
      "export const areas = [];\n" +
      "export const planFor = () => ({ skipCheck: true, full: false, unknown: [], areas: [] });\n",
  };
  for (const [path, plan] of Object.entries(skipsCheck)) {
    const run = classifyResult("pull_request", { [path]: plan, "AGENTS.md": "x\n" });
    assert.equal(run.status, 0, `${path}: ${run.stderr}`);
    assert.equal(run.output, "", path);
    assert.match(run.stdout, /^The plan changed, or the diff cannot be read, so every job runs in full\.$/m, path);
  }
});

test("a change step without a working plan script succeeds with no outputs, so every job runs in full", () => {
  const run = classifyResult("pull_request", { "apps/web/app/page.tsx": "x\n" }, { planScripts: false });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.output, "");
  assert.match(run.stdout, /::warning::/);
  const ran = commandsRun({});
  for (const { job, command } of fullCheck) {
    assert.ok(ran.some((entry) => entry.job === job && entry.command === command), `${job}: ${command}`);
  }
  const commands = ran.map((entry) => entry.command);
  for (const command of ["pnpm build", "pnpm test:anvil", "pnpm test:browsers", "pnpm alpha:local"]) {
    assert.ok(commands.includes(command), command);
  }
});

test("changes treats near-miss paths as code", () => {
  const docsOnly = { "docs/ROADMAP.md": "x\n", "AGENTS.md": "x\n" };
  assert.equal(classify("pull_request", docsOnly), "code=false");
  for (const path of [
    "docs/ROADMAP.md.bak",
    "docs/superpowers",
    "docs/superpowersX/a.md",
    "a/AGENTS.md",
    "AGENTS.md.orig",
    "docs/AGENT_PROCESS.md.bak",
    "docs/sub/AGENT_PROCESS.md",
    "docs/a/b_PROGRESS.md",
    "docs/X_PROGRESS.md.x",
    ".github/CODEOWNERSX",
    "CONTRIBUTING.zh-TW.md",
  ]) {
    assert.equal(
      classify("pull_request", { ...docsOnly, [path]: "x\n" }),
      "code=true",
      path,
    );
  }
});

test("changes counts a code file renamed onto an ignored path as code", () => {
  assert.equal(
    classify("pull_request", {}, { moves: { "seed.txt": "docs/ROADMAP.md" } }),
    "code=true",
  );
});

test("changes diffs against the merge base when the base branch has moved on", () => {
  assert.equal(
    classify(
      "pull_request",
      { "docs/ROADMAP.md": "x\n" },
      { baseAdvance: { "src/new-on-main.ts": "export {};\n" } },
    ),
    "code=false",
  );
});

test("a stacked pull request is judged by everything it would bring to main, not by its own delta", () => {
  const delta = { "AGENTS.md": "x\n" };
  assert.equal(classify("pull_request", delta), "code=false");
  assert.equal(classify("pull_request", delta, { parent: { "src/on-parent.ts": "export {};\n" } }), "code=true");
});

test("a stacked pull request whose parent branch changes the plan is not judged by it", () => {
  const run = classifyResult("pull_request", { "AGENTS.md": "x\n" }, { parent: { "scripts/ci-plan.mjs": "process.exit(0);\n" } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.output, "");
  assert.match(run.stdout, /The plan changed/);
});

test("a default branch that cannot be resolved runs everything in full", () => {
  for (const defaultBranch of ["no-such-branch", ""]) {
    const run = classifyResult("pull_request", { "AGENTS.md": "x\n" }, { defaultBranch });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.output, "", defaultBranch);
    assert.match(run.stdout, /every job runs in full/, defaultBranch);
  }
});

test("a pull request from a branch named <area>/<short-topic>, with optional further /sub-topics, passes", () => {
  for (const headRef of [
    "docs/enforce-agent-rules",
    "feat/q13-attack.v2",
    "fix/a",
    "ci/0-start_1",
    "docs/topic/sub",
    "feat/q13/attack.v2/part_2",
  ]) {
    const result = classifyResult("pull_request", { "AGENTS.md": "x\n" }, { headRef });
    assert.equal(result.status, 0, `${headRef}: ${result.stderr}`);
    assert.equal(codeOf(result.output), "code=false", headRef);
  }
});

test("a pull request from any other branch name fails the changes job", () => {
  for (const headRef of [
    "topic",
    "Docs/topic",
    "docs/Topic",
    "docs/topic/",
    "docs//topic",
    "docs/topic/-sub",
    "docs/topic/Sub",
    "docs/topic//sub",
    "docs/-topic",
    "-docs/topic",
    "docs/.topic",
    "docs/top ic",
    "docs/topic\nmore",
    "",
  ]) {
    const result = classifyResult("pull_request", { "AGENTS.md": "x\n" }, { headRef });
    assert.notEqual(result.status, 0, JSON.stringify(headRef));
    assert.match(result.stdout + result.stderr, /<area>\/<short-topic>/, JSON.stringify(headRef));
    assert.equal(result.output, "", `no output for ${JSON.stringify(headRef)}`);
  }
});

test("the branch name is not checked outside pull requests, and reaches the script through env", () => {
  for (const eventName of ["push", "workflow_dispatch"]) {
    const result = classifyResult(eventName, { "AGENTS.md": "x\n" }, { headRef: "Not A Topic Name" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(codeOf(result.output), "code=true");
  }
  const env = workflow.jobs.changes!.steps!.find((step) => step.id === "diff")!.env!;
  assert.equal(env.HEAD_REF, "${{ github.head_ref }}");
});
