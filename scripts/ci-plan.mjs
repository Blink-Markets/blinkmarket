import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { areas, planFor } from "./verify-plan-areas.mjs";

// What the pull request workflow runs, for the `changes` job of .github/workflows/ci.yml. It takes
// the table of scripts/verify-plan-areas.mjs and writes one job output per row that has a job of
// its own or a step in the `check` job, plus `check-mode`: `selected` (the `check` job runs the
// unit tests the change reaches) or `full` (all of `pnpm check`: its steps in the `check` job and
// its unit tests in the parts of `unit-tests`).
//
// The change is everything the pull request would bring to the default branch: the diff from the
// merge base of origin/<default branch> and its head, whatever its own base is. A stacked pull
// request (based on another task branch) can be retargeted to the default branch without a new run,
// so judging only its delta would leave the checks of the branches below it never run for it.
//
// Whatever is uncertain runs everything in full: an event that is not a pull request, a diff that
// cannot be read or is empty, a change to the workflow, the pins, the manifests or the plan itself,
// a path the table does not know, and any error here. The workflow skips a job only on an output
// that says 'false' and selects tests only on 'selected', so a plan that writes nothing also runs
// everything.
//
// It imports only Node, because the job installs nothing.
// Reads EVENT_NAME, DEFAULT_BRANCH, HEAD_SHA, IGNORED (the documentation-only pattern) and appends
// to GITHUB_OUTPUT.

export const outputNames = [
  "check",
  "check-mode",
  ...areas.filter((area) => area.perPush && !area.always).map((area) => area.id),
];

// A file name is data: escaped, it cannot break a log line and be read as a workflow command.
const printable = (text) => JSON.stringify(text).slice(1, -1);

const outputs = (value, mode) =>
  Object.fromEntries(outputNames.map((name) => [name, name === "check-mode" ? mode : value(name)]));

/**
 * The outputs for a change. `paths` is null when the diff could not be read. `reason` says why
 * everything runs, else it is null; `failed` marks a reason that is a fault of the plan or its
 * inputs rather than the change.
 */
export function ciPlan({ eventName, paths, ignored }) {
  const everything = (reason, failed = false) => ({
    outputs: outputs(() => "true", "full"),
    reason,
    failed,
  });
  if (eventName !== "pull_request") {
    return everything(`the event is ${eventName || "not named"}, not a pull request`);
  }
  if (paths === null) return everything("the diff could not be read", true);
  if (paths.length === 0) return everything("the diff is empty", true);
  try {
    if (!ignored) throw new Error("no documentation-only pattern");
    const plan = planFor(paths, new RegExp(ignored));
    if (plan.full) {
      const why =
        plan.unknown.length > 0
          ? `the table does not know ${printable(plan.unknown[0])}`
          : "the workflow, the pins, the manifests or the plan changed";
      return everything(why);
    }
    const value = (name) => String(!plan.skipCheck && (name === "check" || plan.areas.includes(name)));
    return { outputs: outputs(value, "selected"), reason: null, failed: false };
  } catch (error) {
    return everything(`the plan failed (${String(error.message).split("\n")[0]})`, true);
  }
}

/**
 * The paths the pull request would bring to the default branch (three-dot, both sides of a
 * rename), or null when git cannot say, an unresolved default branch included.
 */
function pullRequestPaths(defaultBranch, head) {
  if (!defaultBranch || !head) return null;
  const range = `refs/remotes/origin/${defaultBranch}...${head}`;
  try {
    return execFileSync("git", ["diff", "-z", "--name-only", "--no-renames", range], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split("\0")
      .filter((path) => path !== "");
  } catch (error) {
    console.log(String(error.stderr ?? error.message).trim().split("\n")[0]);
    return null;
  }
}

function main(env) {
  const eventName = env.EVENT_NAME ?? "";
  const paths = eventName === "pull_request" ? pullRequestPaths(env.DEFAULT_BRANCH, env.HEAD_SHA) : null;
  if (paths !== null) {
    console.log("Changed paths:");
    // Escaped and prefixed.
    for (const path of paths) console.log(`- ${printable(path)}`);
  }
  const plan = ciPlan({ eventName, paths, ignored: env.IGNORED });
  if (plan.reason !== null) console.log(`Everything runs in full: ${plan.reason}.`);
  if (plan.failed) console.log(`::warning::The CI plan runs everything in full: ${plan.reason.replace(/[\r\n%]/g, " ")}.`);
  const lines = Object.entries(plan.outputs).map(([name, value]) => `${name}=${value}`);
  console.log(lines.join("\n"));
  // One write, so the outputs are all there or none is.
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.env);
}
