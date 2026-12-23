import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
};
export type Job = {
  needs?: string | string[];
  if?: string;
  env?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: Step[];
};
export type Workflow = {
  on: Record<string, { "paths-ignore"?: string[]; branches?: string[] } | null>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs: Record<string, Job>;
};

export const ciText = readFileSync(".github/workflows/ci.yml", "utf8");
export const workflow = parse(ciText) as Workflow;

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

/** An output the plan did not write is the empty string, as in a GitHub expression. */
export function holds(expression: string | undefined, outputs: Record<string, string>): boolean {
  if (expression === undefined) return true;
  const { output, operator, value } = parseCondition(expression);
  const actual = outputs[output] ?? "";
  return operator === "==" ? actual === value : actual !== value;
}

/** Steps that prepare the runner and verify nothing: the browser install and the OS lookup. */
const prepares = (step: Step): boolean =>
  step.id === "os" || (step.run?.startsWith("pnpm exec playwright install") ?? false);

/** Every verification command of the planned and the always-run jobs that `outputs` starts. */
export function commandsRun(outputs: Record<string, string>): { job: string; command: string }[] {
  const run: { job: string; command: string }[] = [];
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === "changes" || name === "ci-ok" || !holds(job.if, outputs)) continue;
    for (const step of job.steps ?? []) {
      if (step.run === undefined || prepares(step) || !holds(step.if, outputs)) continue;
      // `if: failure()` uploads carry no command, so every step here has a plan condition or none.
      run.push({ job: name, command: step.run.trim() });
    }
  }
  return run;
}
