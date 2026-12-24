import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";

// docs/VERIFICATION.md, "A new gate starts in observe mode": an observing rule reports what it
// would refuse and passes. Changing its mode to "enforce" makes it blocking.

export type Mode = "observe" | "enforce";

/**
 * `problems` are what the rule would refuse. An observing rule writes them to the log and, on
 * GitHub, to the job summary (`summaryFile`): a test's output is prefixed by the runner, so a
 * workflow command in it would not annotate anything.
 */
export function judge(
  mode: Mode,
  rule: string,
  problems: readonly string[],
  advice: string,
  print: (line: string) => void = (line) => console.log(line),
  summaryFile: string | undefined = process.env.GITHUB_STEP_SUMMARY,
): void {
  if (mode === "enforce") {
    assert.deepEqual(problems, [], advice);
    return;
  }
  if (problems.length === 0) return;
  for (const problem of problems) print(`OBSERVE ${rule} (would fail when enforced): ${problem}`);
  print(`OBSERVE ${rule}: ${advice}`);
  if (summaryFile) {
    const blocks = problems.map((problem) => "```\n" + problem + "\n```\n").join("");
    appendFileSync(summaryFile, `### Observing: ${rule} would fail\n\n${advice}\n\n${blocks}\n`);
  }
}
