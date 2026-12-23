import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { observing } from "./check-eslint-rules.mjs";
import { judge } from "./check-observe.ts";
import { compareWithAllowlist, type Allowed, type Finding } from "./check-test-hygiene.ts";

// `pnpm lint`: the rules of eslint.config.mjs over tests/, against the existing violations below.
// A new violation of an enforcing rule fails; an observing rule (check-eslint-rules.mjs) reports.

const cleanup = "clean-up: a later step must run whatever this one did";
const optional = "a file that may not exist yet reads as empty";
const probe = "the throw is the answer: the process or the group is gone";
const restore = "saves the value and restores it in the same test";
const byCallee = "the assertions are in the body the test passes to a helper";

export const allowedLint: readonly Allowed[] = [
  ["tests/agents-forecaster-events.test.ts", "blink/no-env-write", ["[name]", "[name]", "[name]", "*"], restore],
  ["tests/agents-watch.test.ts", "blink/no-env-write", ["[name]", "[name]", "[name]", "[name]"], restore],
  [
    "tests/cdp/cdp-wallet.test.ts",
    "blink/no-env-write",
    ["DISABLE_CDP_ERROR_REPORTING", "DISABLE_CDP_USAGE_TRACKING"],
    "turns the SDK's reporting off for the whole file; never runs in CI",
  ],
  ["tests/llm-agent-sdk.test.ts", "blink/no-env-write", ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"], restore],
  [
    "tests/q13-llm-budget.test.ts",
    "blink/no-env-write",
    ["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_LOG", "ANTHROPIC_AUTH_TOKEN", "[name]", "[name]"],
    restore,
  ],

  ["tests/agents-forecaster-events.test.ts", "blink/no-swallowed-error", 4, "debt: a failing tick passes if the outcome holds; " + optional],
  ["tests/alpha-lifecycle.test.ts", "blink/no-swallowed-error", 3, `${probe}; ${optional}`],
  ["tests/anvil/agents-market-roles.test.ts", "blink/no-swallowed-error", 1, "skips logs of another contract while decoding"],
  ["tests/anvil/agents-resolution-roles.test.ts", "blink/no-swallowed-error", 1, "debt: retries any error from Anvil"],
  ["tests/anvil/llm-agent-serve.test.ts", "blink/no-swallowed-error", 1, probe],
  ["tests/autonomous-cancellation.test.ts", "blink/no-swallowed-error", 3, `${probe}; ${optional}`],
  ["tests/cdp/redact.ts", "blink/no-swallowed-error", 2, "redaction must not throw on a hostile error object"],
  ["tests/helpers/anvil.ts", "blink/no-swallowed-error", 1, "polls until the node answers, with a deadline"],
  ["tests/helpers/contract-wallet.ts", "blink/no-swallowed-error", 1, "tells the compiler the import is missing"],
  ["tests/helpers/fake-log-chain.ts", "blink/no-swallowed-error", 1, optional],
  ["tests/helpers/lifecycle.ts", "blink/no-swallowed-error", 1, "the rejection of an abandoned body is expected"],
  ["tests/helpers/process-group.ts", "blink/no-swallowed-error", 2, probe],
  ["tests/helpers/rfq-stack.ts", "blink/no-swallowed-error", 5, cleanup],
  ["tests/helpers/signature-verifier.ts", "blink/no-swallowed-error", 1, "debt: any error of the fake verifier reads as an invalid signature"],
  ["tests/helpers/trader-agent.ts", "blink/no-swallowed-error", 1, cleanup],
  ["tests/platform-keys.test.ts", "blink/no-swallowed-error", 1, "debt: a source folder that cannot be read drops out of the key scan"],
  ["tests/postgres/alerts.test.ts", "blink/no-swallowed-error", 3, optional],
  ["tests/postgres/database-lifecycle.test.ts", "blink/no-swallowed-error", 1, "marks an abandoned promise as handled"],
  ["tests/postgres/forecasts.test.ts", "blink/no-swallowed-error", 1, cleanup],
  ["tests/postgres/identity.test.ts", "blink/no-swallowed-error", 2, cleanup],
  ["tests/postgres/service-clocks.test.ts", "blink/no-swallowed-error", 1, "a service that is not listening yet reads as status 0"],
  ["tests/repo-conventions.test.ts", "blink/no-swallowed-error", 3, "a missing ref or an unparsable source is the answer"],
  ["tests/web-api-reader.test.ts", "blink/no-swallowed-error", 2, "only the number of requests sent is under test"],

  ["tests/helpers/anvil.ts", "@typescript-eslint/await-thenable", 1, "debt: awaits a value that is not a promise"],

  ["tests/local-alpha-cleanup.test.ts", "blink/test-has-assertion", 1, "passes when the call does not reject, which is the point"],
  ["tests/mechanism-model-bounty.test.ts", "blink/test-has-assertion", 2, byCallee],
  ["tests/mechanism-model-q19.test.ts", "blink/test-has-assertion", 2, byCallee],
  ["tests/mechanism-model-vectors.test.ts", "blink/test-has-assertion", 2, byCallee],
  ["tests/q13-criteria.test.ts", "blink/test-has-assertion", 1, "verifyResultsHash throws; it is imported from the script under test"],
];

interface Result {
  filePath: string;
  messages: readonly { ruleId: string | null; severity: number; line: number; message: string }[];
}

/** What fails the run and what is only reported, among the results of a lint of `root`. */
export function lintProblems(root: string, results: readonly Result[], allowed: readonly Allowed[], observed: ReadonlySet<string>) {
  const findings = new Map<string, Finding[]>();
  const failures: string[] = [];
  for (const result of results) {
    const path = relative(root, result.filePath).split(sep).join("/");
    for (const message of result.messages) {
      if (message.ruleId === null) {
        // A parse error has no rule. A warning without one is a disable comment that noInlineConfig ignores.
        if (message.severity === 2) failures.push(`${path}:${message.line}: ${message.message}`);
        continue;
      }
      const list = findings.get(path) ?? [];
      // A message that opens with a name in backticks says what it is about.
      const subject = /^`([^`]+)`: /.exec(message.message)?.[1];
      list.push({ line: message.line, kind: message.ruleId, text: message.message, ...(subject === undefined ? {} : { subject }) });
      findings.set(path, list);
    }
  }
  const watched: string[] = [];
  const rules = new Set([...allowed.map(([, rule]) => rule), ...[...findings.values()].flat().map((finding) => finding.kind)]);
  for (const rule of [...rules].sort()) {
    const only = new Map([...findings].map(([path, list]) => [path, list.filter((finding) => finding.kind === rule)]));
    const { unlisted, stale } = compareWithAllowlist(only, allowed.filter(([, kind]) => kind === rule));
    (observed.has(rule) ? watched : failures).push(...unlisted, ...stale);
  }
  return { failures, observed: watched };
}

async function main(): Promise<void> {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const results = await new ESLint({ cwd: root }).lintFiles(["tests"]);
  const { failures, observed } = lintProblems(root, results, allowedLint, new Set(observing));
  judge("observe", "lint", observed, "see eslint.config.mjs and the allowlist in scripts/check-lint.ts");
  for (const failure of failures) console.error(failure);
  if (failures.length > 0) {
    console.error(`pnpm lint: ${failures.length} problem(s). Fix the test; the allowlist in scripts/check-lint.ts only shrinks.`);
    process.exitCode = 1;
  } else {
    console.log(`pnpm lint: ${results.length} files, no new violation of an enforcing rule.`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
