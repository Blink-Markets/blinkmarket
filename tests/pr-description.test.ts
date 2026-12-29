import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { descriptionProblems } from "../scripts/check-pr-description.ts";

// What scripts/check-pr-description.ts reports about a pull request's title and body.

const head = "1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d";

const template = `## What and why

<!-- What changes. -->

## Areas touched

- [ ] Backend
- [ ] Docs only

## Verification

<!-- The commands. -->

| Command | Result |
| --- | --- |
| \`pnpm check:changed\` | |

Not run, and why:

## Review

<!-- Reviewer and commit. -->
`;

const sections = {
  what: "Refuses a bad id. The caller sees a 404.",
  areas: "- [x] Backend\n- [ ] Docs only",
  verification: "| Command | Result |\n| --- | --- |\n| `pnpm check` | 40 passed |\n\nNot run, and why: none.",
  review: "Reviewed commit 1a2b3c4; no open Important finding.",
};

const body = (changes: Partial<typeof sections> = {}) => {
  const s = { ...sections, ...changes };
  return `## What and why\n\n${s.what}\n\n## Areas touched\n\n${s.areas}\n\n## Verification\n\n${s.verification}\n\n## Review\n\n${s.review}\n`;
};

const problems = (text: string, title = "fix(api): refuse a bad id") =>
  descriptionProblems({ title, body: text, headSha: head, template });

test("a filled-in description passes", () => {
  assert.deepEqual(problems(body()), []);
  assert.deepEqual(problems(body(), "build(deps): bump tsx from 4.1.0 to 4.2.0"), []);
  assert.deepEqual(problems(body(), "contracts: embed the seed"), []);
});

test("a title without a prefix or an imperative verb is reported", () => {
  for (const title of ["Refuse a bad id", "fix: added a check", "fix: adds a check", "docs: recording a run", ""]) {
    assert.deepEqual(problems(body(), title).map((hit) => hit.split(":")[0]), ["title"], title);
  }
});

test("a missing, empty or untouched section is reported", () => {
  assert.deepEqual(problems(body().replace("## Review", "## Notes")), ["section `Review` is missing"]);
  assert.deepEqual(problems(body({ what: "<!-- later -->" })), ["section `What and why` is empty"]);
  assert.deepEqual(problems(body({ areas: "- [ ] Backend\n- [ ] Docs only" })), ["section `Areas touched` is not filled in"]);
  assert.equal(problems(template).filter((hit) => hit.startsWith("section ")).length, 4);
  assert.equal(problems("").length, 4);
});

test("a heading inside a code block is text, and only the block's own fence closes it", () => {
  for (const block of ["```text\n~~~\n```", "````\n```\n````", "```\n```js\n```", "~~~\n```\n~~~"]) {
    assert.deepEqual(problems(body({ what: `Refuses a bad id.\n\n${block}` })), [], block);
  }
  // A fence with text after it closes nothing, so the headings up to the bare one stay inside.
  const hidden = body({ what: "Text.\n\n```\n```js" }).replace("## Review", "```\n## Review");
  assert.deepEqual(problems(hidden), ["section `Areas touched` is missing", "section `Verification` is missing"]);
});

test("a verification table without a result is reported", () => {
  const empty = "| Command | Result |\n| --- | --- |\n| `pnpm check` | |\n\nNot run, and why: none.";
  assert.deepEqual(problems(body({ verification: empty })), ["Verification: no table row has a result"]);
});

test("a `not run` without a reason is reported", () => {
  const table = (result: string, note = "none.") =>
    body({ verification: `| Command | Result |\n| --- | --- |\n| \`pnpm check\` | 1 passed |\n| \`pnpm test:alpha\` | ${result} |\n\nNot run, and why: ${note}` });
  for (const result of ["not run", "Not run locally", "not run here"]) {
    assert.match(problems(table(result))[0] ?? "", /^`not run` without a reason/, result);
  }
  for (const result of ["not run: needs PostgreSQL", "not run locally; CI ran it", "needs Docker, not run"]) {
    assert.deepEqual(problems(table(result)), [], result);
  }
  assert.match(problems(table("1 passed", ""))[0] ?? "", /^`not run` without a reason/);
  for (const note of ["not run locally", "Not run here yet.", "`pnpm test:alpha`"]) {
    assert.match(problems(table("1 passed", note))[0] ?? "", /^`not run` without a reason/, note);
  }
  assert.deepEqual(problems(table("1 passed", "not run locally; CI ran it")), []);
  assert.deepEqual(problems(table("1 passed", "\n\n- the drill runs nightly")), []);
});

test("the reviewed commit has to be the head", () => {
  assert.deepEqual(problems(body({ review: "Approved by a second agent." })), ["Review: names no reviewed commit"]);
  assert.deepEqual(problems(body({ review: "Reviewed 9f8e7d6, approved." })), [
    "Review: the reviewed commit 9f8e7d6 is not the head 1a2b3c4",
  ]);
  assert.deepEqual(problems(body({ review: `Round 1 at 9f8e7d6, round 2 at ${head}.` })), []);
});

test("Chinese outside quotes is reported, in the title and in the body", () => {
  assert.equal(problems(body({ what: "\u4fee\u6b63\u4e00\u500b\u932f\u8aa4" })).length, 1);
  assert.equal(problems(body(), "fix: \u4fee\u6b63 the id").length, 1);
  assert.deepEqual(problems(body({ what: 'The user asked "\u4fee\u6b63" (fix it).' })), []);
});

test("a line that starts with inline code in three backticks opens no code block", () => {
  assert.deepEqual(problems(body({ what: "```pnpm check``` passes." })), []);
  assert.deepEqual(problems(body({ what: "````a ``` b```` is quoted." })), []);
});

test("a line number counts the lines of comments", () => {
  const what = "<!--\nwhat changes\n-->\n\u4fee\u6b63";
  assert.match(problems(body({ what }))[0] ?? "", /^description line 6: Chinese/);
  const verification = `<!--\n-->\n${sections.verification}\n\n- drill: not run`;
  const line = body({ verification }).split("\n").indexOf("- drill: not run") + 1;
  assert.deepEqual(problems(body({ verification })), [`\`not run\` without a reason, on line ${line} of the description`]);
});

test("the script reads the event from the environment and never fails while observing", () => {
  const temp = mkdtempSync(join(tmpdir(), "pr-description-"));
  const summary = join(temp, "summary.md");
  const run = (env: Record<string, string>) =>
    execFileSync(process.execPath, ["scripts/check-pr-description.ts"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, ...env },
    });
  try {
    const bad = run({ PR_TITLE: "Stuff\n::error::injected", PR_BODY: "\u4fee\u6b63\n::stop-commands::x", PR_HEAD_SHA: head });
    assert.match(bad, /OBSERVE pr-description \(would fail when enforced\): title/);
    // Text of the pull request never starts a line of the log, where it would be read as a command.
    assert.deepEqual(bad.split("\n").filter((line) => line.startsWith("::")).map((line) => line.split(" ")[0]), ["::warning"]);
    assert.match(readFileSync(summary, "utf8"), /Observing: pr-description/);
    assert.match(run({ PR_TITLE: "x", PR_BODY: "", PR_AUTHOR_TYPE: "Bot" }), /a bot writes its own description/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("nothing the pull request wrote reaches the log as a workflow command", () => {
  // The runner reads `##[command]` anywhere in a line, and `::command::` at the start of one. The
  // lines with Chinese in them are the ones the report quotes.
  const han = "\u4fee";
  const output = execFileSync(process.execPath, ["scripts/check-pr-description.ts"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      PR_TITLE: `${han} ##[add-mask]the`,
      PR_BODY: `${han} text ##[error]boom\n::add-mask::${han}\n###[add-mask]${han}\r::add-mask::${han}`,
      PR_HEAD_SHA: head,
    },
  });
  // Quoted, and harmless: the words are still there to read.
  for (const word of ["[add-mask]the", "[error]boom", "::add-mask::"]) assert.ok(output.includes(word), word);
  assert.ok(!output.includes("##["), output);
  const commands = output.split(/\r?\n|\r/).filter((line) => line.trimStart().startsWith("::"));
  assert.deepEqual(commands.map((line) => line.split(" ")[0]), ["::warning"]);
});

test("the workflow hands the pull request's text to the script through the environment only", () => {
  const workflow = readFileSync(".github/workflows/pr-description.yml", "utf8");
  const commands = workflow.split("\n").filter((line) => /^\s*(- )?run:/.test(line));
  assert.deepEqual(commands.map((line) => line.trim()), ["run: node scripts/check-pr-description.ts"]);
  assert.match(workflow, /^permissions:\n {2}contents: read\n(?! )/m);
  for (const name of ["PR_TITLE", "PR_BODY", "PR_HEAD_SHA", "PR_AUTHOR_TYPE"]) {
    assert.match(workflow, new RegExp(`^ +${name}: \\$\\{\\{ github\\.event\\.pull_request\\.`, "m"), name);
  }
});
