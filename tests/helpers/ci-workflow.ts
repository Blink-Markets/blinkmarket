import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";

// Reads .github/workflows/ci.yml the way GitHub runs it, far enough to answer which commands a set
// of plan outputs starts. tests/ci-workflow.test.ts and tests/verify-plan.test.ts share it. It
// understands only the conditions the workflow is allowed to use, and fails on any other one.

export type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  shell?: string;
  "working-directory"?: string;
};
export type Job = {
  needs?: string | string[];
  if?: string;
  container?: string | { image?: string; options?: string };
  env?: Record<string, string>;
  services?: unknown;
  permissions?: unknown;
  defaults?: unknown;
  outputs?: Record<string, string>;
  strategy?: { "fail-fast"?: boolean; matrix?: Record<string, unknown> };
  steps?: Step[];
};
export type Workflow = {
  on: Record<string, { "paths-ignore"?: string[]; branches?: string[] } | null>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  env?: Record<string, string>;
  permissions?: unknown;
  defaults?: unknown;
  jobs: Record<string, Job>;
};

// Every action the workflows and the setup action may use, by its whole reference: a branch or
// another tag after `@` is other code in the same place. A version bump edits this list.
export const actions = {
  checkout: "actions/checkout@v4",
  setup: "./.github/actions/setup",
  pnpm: "pnpm/action-setup@v4",
  node: "actions/setup-node@v4",
  cache: "actions/cache@v4",
  uploadArtifact: "actions/upload-artifact@v4",
  configurePages: "actions/configure-pages@v5",
  uploadPages: "actions/upload-pages-artifact@v3",
  deployPages: "actions/deploy-pages@v4",
  claude: "anthropics/claude-code-action@bbf0250c9672175517039bce8e01e0ec1dfc7b23",
};

/**
 * A step in one line: its keys, the names under `env` and `with`, the shell, then the action it
 * uses, or its id, or its command. A script with an id is held by the tests that run it.
 */
export function shapeOfStep(step: Step): string {
  const keys = Object.entries(step)
    .map(([key, value]) => {
      if (key === "env" || key === "with") return `${key}(${Object.keys(value as object).sort().join(" ")})`;
      return key === "shell" ? `shell(${String(value)})` : key;
    })
    .sort();
  return `${keys.join(" ")} | ${step.uses ?? (step.id === undefined ? step.run : `id ${step.id}`)}`;
}

/**
 * The step of the `conventions` job. A variable that an earlier step wrote to $GITHUB_ENV can skip
 * every test (NODE_TEST_CONTEXT, even empty, or a test filter in NODE_OPTIONS), so they are removed.
 */
const conventionsEnv = "env -u NODE_OPTIONS -u NODE_TEST_CONTEXT ";
export const conventionsCiRun = `${conventionsEnv}node --import tsx --test tests/repo-conventions.test.ts`;

export const ciText = readFileSync(".github/workflows/ci.yml", "utf8");
// YAML reads `run: true` as a boolean, and a step's command is text.
const asWritten = (parsed: Workflow): Workflow => {
  for (const step of Object.values(parsed.jobs).flatMap((job) => job.steps ?? [])) {
    if (step.run !== undefined) step.run = String(step.run);
  }
  return parsed;
};
export const workflow = asWritten(parse(ciText) as Workflow);

/** Every workflow of the repository, parsed. GitHub reads no other file of the directory. */
export const workflowFiles = (): { file: string; parsed: Workflow }[] =>
  readdirSync(".github/workflows")
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => {
      const file = `.github/workflows/${name}`;
      return { file, parsed: asWritten(parse(readFileSync(file, "utf8")) as Workflow) };
    });

export const needsOf = (job: Job): string[] =>
  job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs];

/** The jobs that do not wait for the plan: the plan itself, the lints and the verdict. */
export const unplannedJobs = ["changes", "conventions", "ci-ok"];

export type Condition = { output: string; operator: "==" | "!="; value: string };

/** `needs.changes.outputs.<name> ==|!= '<value>'`, the one form a planned condition takes. */
export function parseCondition(expression: string): Condition {
  const match = /^needs\.changes\.outputs\.([a-z0-9-]+) (==|!=) '([a-z]+)'$/.exec(expression.trim());
  assert.ok(match, `a condition that does not come from the plan: ${expression}`);
  return { output: match[1]!, operator: match[2] as "==" | "!=", value: match[3]! };
}

/** One part of the unit tests of a full run: `pnpm test`, with node's own shard of the files. */
export const unitPartCommand = 'pnpm exec node --import tsx --test --test-shard="$PART/$PARTS" tests/*.test.ts';

/** One part of the browser suite: `pnpm test:browsers`, with Playwright's own shard of the tests. */
export const browserPartCommand = 'pnpm test:browsers --shard="$PART/$PARTS"';

/**
 * What a full run runs in place of `pnpm check`: the `check` job's steps and the parts of the
 * `unit-tests` job. tests/check-changed.test.ts holds them to the `check` script.
 */
export const fullCheck: { job: string; command: string }[] = [
  { job: "check", command: "pnpm typecheck" },
  { job: "check", command: "pnpm lint" },
  { job: "check", command: "pnpm check:contracts" },
  { job: "check", command: "pnpm check:boundaries" },
  // The compiled contracts again, as the tests read them.
  { job: "unit-tests", command: "pnpm check:contracts" },
  { job: "unit-tests", command: unitPartCommand },
];

/** An output the plan did not write is the empty string, as in a GitHub expression. */
export function holds(expression: string | undefined, outputs: Record<string, string>): boolean {
  if (expression === undefined) return true;
  const { output, operator, value } = parseCondition(expression);
  const actual = outputs[output] ?? "";
  return operator === "==" ? actual === value : actual !== value;
}

/** Every verification command of the planned and the always-run jobs that `outputs` starts. */
export function commandsRun(outputs: Record<string, string>): { job: string; command: string }[] {
  const run: { job: string; command: string }[] = [];
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === "changes" || name === "ci-ok" || !holds(job.if, outputs)) continue;
    for (const step of job.steps ?? []) {
      if (step.run === undefined || !holds(step.if, outputs)) continue;
      // `if: failure()` uploads carry no command, so every step here has a plan condition or none.
      // The conventions job's `env -u` and the browser parts are CI's own: a person runs the command
      // without them.
      const command = step.run.trim().replace(conventionsEnv, "");
      run.push({ job: name, command: command === browserPartCommand ? "pnpm test:browsers" : command });
    }
  }
  return run;
}
