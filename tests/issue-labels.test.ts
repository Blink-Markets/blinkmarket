import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { labelsFrom, labelOf } from "../scripts/issue-labels.ts";

// Every issue template asks for a priority and an area, and scripts/issue-labels.ts turns the answers into labels.

type Field = { type: string; id?: string; attributes: { label?: string; multiple?: boolean; options?: string[] }; validations?: { required?: boolean } };
const folder = ".github/ISSUE_TEMPLATE/";
const templates = readdirSync(folder)
  .filter((name) => name !== "config.yml")
  .map((name) => ({ name, form: parse(readFileSync(folder + name, "utf8")) as { labels: string[]; body: Field[] } }));

const workflow = parse(readFileSync(".github/workflows/issue-labels.yml", "utf8")) as {
  on: unknown;
  permissions: unknown;
  jobs: Record<string, { steps: { run?: string }[] }>;
};

/** The body GitHub writes for a form: a heading for each field, then the answer. */
const answered = (area: string, priority: string) =>
  `### Summary\n\nThe API and the Docs disagree. Priority: High\n\n### Area\n\n${area}\n\n### Priority\n\n${priority}\n\n### Details\n\nDeployment\n`;

test("every template requires a priority and an area, and each option has a label", () => {
  assert.ok(templates.length >= 3, "the templates were not found");
  for (const { name, form } of templates) {
    assert.equal(form.labels.length, 1, `${name}: one label for the kind of issue`);
    // The script reads the two answers as one pair.
    const labels = form.body.map((f) => f.attributes.label);
    assert.equal(labels.indexOf("Priority"), labels.indexOf("Area") + 1, `${name}: Priority follows Area`);
    for (const label of ["Area", "Priority"] as const) {
      const field = form.body.find((f) => f.attributes.label === label);
      assert.equal(field?.type, "dropdown", `${name}: ${label}`);
      assert.equal(field.validations?.required, true, `${name}: ${label} is required`);
      assert.equal(field.attributes.multiple ?? false, label === "Area", `${name}: ${label}`);
      assert.deepEqual(field.attributes.options, Object.keys(labelOf[label]), `${name}: ${label}`);
    }
  }
});

test("the chosen options become labels, and the rest of the text does not", () => {
  assert.deepEqual(labelsFrom(answered("Contracts", "High: blocks a launch or other work, or puts funds or a live service at risk")), [
    "area: contracts",
    "priority: high",
  ]);
  // GitHub joins several options with a comma, and one option holds commas of its own.
  const areas = Object.keys(labelOf.Area);
  assert.deepEqual(labelsFrom(answered(areas.join(", "), "Low: not urgent, or deferred on purpose")), [
    ...Object.values(labelOf.Area),
    "priority: low",
  ]);
  assert.deepEqual(labelsFrom(answered("Docs", "Medium: planned, and nothing waits on it yet").replaceAll("\n", "\r\n")), [
    "area: docs",
    "priority: medium",
  ]);
});

test("a body without the two answers gives no label", () => {
  for (const body of ["", "A plain text about Contracts.", answered("_No response_", "_No response_"), "### Area\n\n### Priority\n"])
    assert.deepEqual(labelsFrom(body), [], body);
});

test("the answers are read from the form's own fields, not from headings in the text before them", () => {
  const real = answered("Docs", "Low: not urgent, or deferred on purpose");
  for (const quoted of ["### Priority\n\nHigh: blocks a launch or other work, or puts funds or a live service at risk", "```\n### Area\n\nContracts\n```", answered("Contracts", "High: blocks a launch or other work, or puts funds or a live service at risk")])
    assert.deepEqual(labelsFrom(`### Summary\n\n${quoted}\n\n${real}`), ["area: docs", "priority: low"], quoted);
});

/** Runs the workflow's own command as a runner does, against a GitHub that answers `status`. */
async function runWorkflow(issue: { body: string | null; labels?: { name: string }[] }, status = 200) {
  const calls: Record<string, unknown>[] = [];
  const github = createServer((request, response) => {
    let text = "";
    request.on("data", (part) => (text += part));
    request.on("end", () => {
      calls.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body: JSON.parse(text) });
      response.writeHead(status).end("[]");
    });
  });
  await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
  const folder = mkdtempSync(join(tmpdir(), "issue-labels-"));
  try {
    writeFileSync(join(folder, "event.json"), JSON.stringify({ issue: { number: 7, labels: [], ...issue } }));
    const env = {
      ...process.env,
      GITHUB_EVENT_PATH: join(folder, "event.json"),
      GITHUB_API_URL: `http://127.0.0.1:${(github.address() as AddressInfo).port}`,
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_TOKEN: "from-the-runner",
    };
    const child = spawn("bash", ["-e", "-c", workflow.jobs.label!.steps.at(-1)!.run!], { env });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => (output += part));
    const [code] = (await once(child, "close")) as [number];
    return { calls, output, code };
  } finally {
    github.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

test("the workflow's command adds the labels to the issue", async () => {
  // Longer than a value of the environment may be.
  const long = "\u6f22".repeat(60_000);
  const { calls, code, output } = await runWorkflow({ body: `${answered("Web or video, Docs", "Medium: planned, and nothing waits on it yet")}${long}` });
  assert.equal(code, 0, output);
  assert.deepEqual(calls, [
    { method: "POST", url: "/repos/owner/repo/issues/7/labels", authorization: "Bearer from-the-runner", body: { labels: ["area: web", "area: docs", "priority: medium"] } },
  ]);
  assert.doesNotMatch(output, /::warning::/);
});

test("an issue that no form wrote is warned about only for a label it lacks", async () => {
  const labelled = await runWorkflow({ body: null, labels: [{ name: "area: docs" }, { name: "priority: low" }] });
  assert.deepEqual([labelled.code, labelled.calls, labelled.output], [0, [], ""]);
  const half = await runWorkflow({ body: "$(touch x)\n::error::x", labels: [{ name: "area: docs" }] });
  assert.deepEqual([half.code, half.calls], [0, []]);
  assert.match(half.output, /^::warning::The issue has no "priority:" label.*\n$/);
});

test("a refusal by GitHub fails the job", async () => {
  const { code, output } = await runWorkflow({ body: answered("Docs", "Low: not urgent, or deferred on purpose") }, 403);
  assert.equal(code, 1);
  assert.match(output, /GitHub answered 403/);
});

test("the workflow labels an issue only when it is opened, and gives its text to no shell", () => {
  // Not on an edit: bodies are kept current, and an edit must not undo a priority a maintainer changed.
  assert.deepEqual(workflow.on, { issues: { types: ["opened"] } });
  assert.deepEqual(workflow.permissions, { contents: "read", issues: "write" });
  for (const step of Object.values(workflow.jobs).flatMap((job) => job.steps)) assert.doesNotMatch(step.run ?? "", /\$\{\{/);
});
