import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge, type Mode } from "../scripts/check-observe.ts";
import { actionlint, lintWorkflows, verifyArchive } from "../scripts/check-workflows.ts";

// The workflows are checked by actionlint (scripts/check-workflows.ts). CI has to be able to fetch
// it; elsewhere a machine that cannot says so and skips.
// Observing (docs/VERIFICATION.md): it is another project's analyser, with judgements of its own
// (the runner labels and action inputs it knows), so it is watched before it may block.
const workflowRuleMode: Mode = "observe";

let binary = "";
let unavailable: string | false = false;
try {
  binary = actionlint();
} catch (error) {
  if (process.env.CI) throw error;
  unavailable = `actionlint could not be fetched: ${String(error).split("\n")[0]}`;
}

test("a download that is not the pinned archive is refused", () => {
  assert.throws(() => verifyArchive(Buffer.from("not it"), "0".repeat(64)), /expected 0000/);
});

test("actionlint refuses a workflow with a broken job reference and expression", { skip: unavailable }, () => {
  const temp = mkdtempSync(join(tmpdir(), "workflow-lint-"));
  try {
    const file = join(temp, "bad.yml");
    writeFileSync(
      file,
      "on: push\njobs:\n  a:\n    needs: missing\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${{ github.nope }}\n",
    );
    const report = lintWorkflows(binary, [file], temp);
    assert.match(report, /missing/);
    assert.match(report, /nope/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("every workflow passes actionlint", { skip: unavailable }, () => {
  const files = readdirSync(".github/workflows").map((name) => `.github/workflows/${name}`);
  assert.ok(files.length >= 4, "the workflows were not found");
  const report = lintWorkflows(binary, files);
  judge(workflowRuleMode, "actionlint", report ? report.split("\n") : [], "fix the workflow, or show why actionlint is wrong");
});
