// Has Claude review the pull request in the current directory, for .github/workflows/claude-review.yml. It runs the
// Claude Agent SDK, which has its own package.json here: its program is too large for every install of the repository.
import { appendFileSync, readFileSync } from "node:fs";
import { query } from "@anthropic-ai/claude-agent-sdk";

const text = { type: "string" };
const object = (properties) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
/** The `Review` that scripts/claude-review-comment.ts makes a comment of. */
const schema = object({
  summary: text,
  findings: {
    type: "array",
    items: object({
      severity: { enum: ["Important", "Nit", "Pre-existing"] },
      file: text,
      line: { type: "integer", minimum: 1 },
      title: text,
      failure: text,
    }),
  },
});

const { PATH, HOME, ANTHROPIC_API_KEY, GITHUB_OUTPUT } = process.env;
const options = {
  model: "sonnet",
  maxTurns: 100,
  maxBudgetUsd: 5,
  systemPrompt: { type: "preset", preset: "claude_code" },
  outputFormat: { type: "json_schema", schema },
  // Only the tools that read, and no allow rule: one would open files outside the checkout.
  tools: ["Read", "Grep", "Glob"],
  permissionMode: "dontAsk",
  // No CLAUDE.md, settings or MCP servers of the checkout: they are the pull request's.
  settingSources: [],
  strictMcpConfig: true,
  persistSession: false,
  env: { PATH, HOME, ANTHROPIC_API_KEY },
};

let result;
let failure;
try {
  const prompt = readFileSync(new URL("prompt.md", import.meta.url), "utf8");
  for await (const message of query({ prompt, options })) if (message.type === "result") result = message;
} catch (error) {
  // The SDK also throws after a result that is an error; the result says more.
  failure = error;
}

const spent = `${(result?.total_cost_usd ?? 0).toFixed(2)} USD, ${result?.num_turns ?? 0} turns`;
if (result?.subtype === "success" && result.structured_output) {
  const { summary, findings } = result.structured_output;
  // The next job gets the review in one environment variable, which Linux holds to 128 KiB. So each text is cut by
  // its bytes, at a whole character, without the control characters that JSON writes in six.
  const cut = (value, bytes) =>
    new TextDecoder().decode(Buffer.from(value.replace(/[\0-\x08\x0b-\x1f]/g, "")).subarray(0, bytes), { stream: true });
  const review = {
    summary: cut(summary, 4000),
    findings: findings.slice(0, 20).map((one) => ({ ...one, file: cut(one.file, 300), title: cut(one.title, 300), failure: cut(one.failure, 1200) })),
  };
  appendFileSync(GITHUB_OUTPUT, `review=${JSON.stringify(review)}\n`);
  console.log(`::notice::Reviewed for ${spent}`);
} else {
  const why = result?.result || result?.errors?.join(", ") || failure?.message || "no review came back";
  // One line: GitHub reads a command from any line that starts with `::`.
  console.log(`::error::${`${result?.subtype ?? "no result"}, ${spent}: ${why}`.replace(/\s+/g, " ").slice(0, 500)}`);
  process.exitCode = 1;
}
