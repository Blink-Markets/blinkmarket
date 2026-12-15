import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

// The CI workflow is the one required status check of the pull-request flow
// (CONTRIBUTING.md). A required check that never reports blocks a pull request, so the
// workflow must always run on pull requests and finish in one always-running job, ci-ok.

type Step = { id?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = {
  needs?: string | string[];
  if?: string;
  env?: Record<string, string>;
  steps?: Step[];
};
type Workflow = {
  on: Record<
    string,
    { "paths-ignore"?: string[]; branches?: string[] } | null
  >;
  concurrency?: unknown;
  jobs: Record<string, Job>;
};

const workflow = parse(
  readFileSync(".github/workflows/ci.yml", "utf8"),
) as Workflow;

const needsOf = (job: Job): string[] =>
  job.needs === undefined
    ? []
    : Array.isArray(job.needs)
      ? job.needs
      : [job.needs];

// `conventions` is the one job that always runs; every other job is gated on the changes job.
const alwaysRun = "conventions";
const gated = Object.keys(workflow.jobs).filter(
  (name) => name !== "changes" && name !== "ci-ok" && name !== alwaysRun,
);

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
  assert.ok(workflow.concurrency, "concurrency stays");
});

test("pushes run only on main, since every change arrives through a pull request", () => {
  assert.deepEqual(workflow.on.push?.branches, ["main"]);
});

test("no run script interpolates a ${{ }} expression; values come through env", () => {
  for (const file of ["ci.yml", "pages.yml", "autonomous.yml"]) {
    const parsed = parse(
      readFileSync(`.github/workflows/${file}`, "utf8"),
    ) as Workflow;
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

test("every job but changes and ci-ok needs changes and skips when it says no", () => {
  assert.ok(workflow.jobs.changes, "a changes job exists");
  assert.ok(workflow.jobs["ci-ok"], "a ci-ok job exists");
  assert.ok(gated.length >= 6, `gated jobs: ${gated.join(", ")}`);
  for (const name of gated) {
    const job = workflow.jobs[name]!;
    assert.ok(needsOf(job).includes("changes"), `${name} needs changes`);
    assert.match(
      job.if ?? "",
      /needs\.changes\.outputs\.code\s*==\s*'true'/,
      `${name} runs only when changes found code`,
    );
  }
  assert.deepEqual(needsOf(workflow.jobs.changes!), []);
});

test("ci-ok always runs and needs every other job", () => {
  const ciOk = workflow.jobs["ci-ok"]!;
  assert.match(String(ciOk.if), /always\(\)/);
  assert.deepEqual(
    [...needsOf(ciOk)].sort(),
    ["changes", alwaysRun, ...gated].sort(),
  );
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
      (step) => step.run?.trim() === "node --import tsx --test tests/repo-conventions.test.ts",
    ),
    "it runs the conventions test",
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

function runCiOk(results: string[]) {
  const script = stepRun("ci-ok", "verdict");
  return spawnSync("bash", ["-c", script], {
    env: { ...process.env, NEEDS_RESULTS: results.join(" ") },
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

// Run the changes script against a throwaway repository.
// Options: `moves` renames tracked files on the topic branch (git mv); `baseAdvance` adds a
// commit to main after the topic branched and passes that new tip as the base SHA, the way a
// pull request's base moves when main gets new commits.
function classify(
  eventName: string,
  files: Record<string, string | null>,
  options: {
    moves?: Record<string, string>;
    baseAdvance?: Record<string, string>;
    headRef?: string;
  } = {},
): string {
  const run = classifyResult(eventName, files, options);
  assert.equal(run.status, 0, run.stderr);
  return run.output;
}

// The same run, returning the exit status and stderr so a test can expect a failure.
function classifyResult(
  eventName: string,
  files: Record<string, string | null>,
  options: {
    moves?: Record<string, string>;
    baseAdvance?: Record<string, string>;
    headRef?: string;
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
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    let base = git("rev-parse", "HEAD");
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
      for (const [path, content] of Object.entries(options.baseAdvance)) {
        execFileSync("mkdir", ["-p", join(dir, path, "..")]);
        writeFileSync(join(dir, path), content);
      }
      git("add", "-A");
      git("commit", "-q", "-m", "main moves on");
      base = git("rev-parse", "HEAD");
      git("checkout", "-q", "topic");
    }
    const output = join(dir, ".gh-output");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", stepRun("changes", "diff")], {
      cwd: dir,
      env: {
        ...env,
        EVENT_NAME: eventName,
        BASE_SHA: base,
        HEAD_SHA: head,
        HEAD_REF: options.headRef ?? "docs/example-topic",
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
    assert.equal(result.output, "code=false", headRef);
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
    assert.equal(result.output, "code=true");
  }
  const env = workflow.jobs.changes!.steps!.find((step) => step.id === "diff")!.env!;
  assert.equal(env.HEAD_REF, "${{ github.head_ref }}");
});
